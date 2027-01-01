// One router for the app's own backend calls, so the Hobby plan's 12 function
// limit has headroom and there is a single place to reason about auth.
//
// Actions (new style):  /api?a=admin | log | trim | room
// Legacy paths still work unchanged:  /api/fn?name=<fn>  and  /api/admin-auth
// (see vercel.json rewrites), because the whole app calls those today and a
// rename with no compatibility layer would take audio, AI chat and Group Study
// down in one deploy.
//
// Why a router at all: every new endpoint used to cost a function slot, and the
// last one to be added made the deployment fail outright.

import adminHandler, { checkAdminPassword, adminToken, isAdminRequest, dailyIpHash } from './_admin-auth.js';

const PROXY_BASE = 'https://elara-c85c9ecb.base44.app/functions/';
const VISIT_URL = 'https://superagent-7ce6afb1.base44.app/functions/visitLog';
const VISIT_KEY = process.env.VISIT_KEY || '';

// Backend functions this router is allowed to forward to. Anything else is a
// 400, so the router cannot be turned into an open proxy.
const ROOM_TARGETS = new Set(['groupVoiceHub', 'liveHub', 'getAppConfig', 'saveAppConfig', 'islamicAiProxy']);

function parseBody(req) {
  let b = req.body;
  if (typeof b === 'string') {
    try { b = JSON.parse(b || '{}'); } catch (e) { b = {}; }
  }
  return b || {};
}

function headers(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
}

function trim(v, n) {
  return (v === undefined || v === null) ? '' : String(v).slice(0, n);
}

// ── admin ──────────────────────────────────────────────────────────────────
// Delegates to the existing handler so the throttle, the 15 minute token and
// the cookies stay in exactly one implementation.
async function actionAdmin(req, res) {
  return adminHandler(req, res);
}

// ── visitor log ────────────────────────────────────────────────────────────
async function actionLog(req, res) {
  headers(res);
  if (!VISIT_KEY) { res.status(503).json({ ok: false, error: 'visit logging not configured' }); return; }
  const b = parseBody(req);
  const action = String(b.action || 'record').slice(0, 20);
  const h = req.headers || {};

  if (action === 'list' || action === 'trim') {
    // a body token, a bearer header, or the HttpOnly admin cookie
    if (!isAdminRequest(req, b.token)) { res.status(401).json({ ok: false, error: 'unauthorised' }); return; }
  }

  const country = String(h['x-vercel-ip-country'] || '').slice(0, 4);
  let city = '';
  try { city = decodeURIComponent(String(h['x-vercel-ip-city'] || '')).slice(0, 60); } catch (e) { city = String(h['x-vercel-ip-city'] || '').slice(0, 60); }

  const payload = action === 'list'
    ? { action: 'list', limit: Math.min(parseInt(b.limit, 10) || 200, 500) }
    : action === 'trim'
    ? { action: 'trim' }
    : {
        action: 'record',
        session_id: trim(b.session_id, 40),
        view: trim(b.view, 40),
        path: trim(b.path, 160),
        device: trim(b.device, 20),
        os: trim(b.os, 30),
        browser: trim(b.browser, 30),
        screen: trim(b.screen, 20),
        lang: trim(b.lang, 20),
        app_version: trim(b.app_version, 20),
        referrer: trim(b.referrer || h.referer || '', 160),
        agent: b.agent === true,
        new_session: b.new_session === true,
        country,
        city,
        ip_hash: dailyIpHash(req),
        ua: trim(h['user-agent'] || '', 220)
      };

  if (action === 'record' && !payload.session_id) {
    res.status(400).json({ ok: false, error: 'session_id required' });
    return;
  }

  try {
    const r = await fetch(VISIT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-visit-key': VISIT_KEY },
      body: JSON.stringify(payload)
    });
    const d = await r.json().catch(() => ({ ok: false, error: 'bad upstream reply' }));
    res.status(r.status === 200 ? 200 : (r.status >= 400 && r.status < 500 ? r.status : 502)).json(d);
  } catch (e) {
    res.status(502).json({ ok: false, error: 'upstream unreachable' });
  }
}

// ── room and config proxy ──────────────────────────────────────────────────
async function actionRoom(req, res, name) {
  if (!ROOM_TARGETS.has(name)) {
    res.status(400).json({ ok: false, error: 'unknown function' });
    return;
  }
  try {
    const init = { method: req.method, headers: { 'Content-Type': 'application/json' } };
    if (req.method === 'POST') {
      init.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
    }
    const r = await fetch(PROXY_BASE + name, init);
    const text = await r.text();
    headers(res);
    res.status(r.status);
    try { res.json(JSON.parse(text)); } catch (e) { res.send(text); }
  } catch (e) {
    res.status(502).json({ ok: false, error: 'upstream fetch failed' });
  }
}

export default async function handler(req, res) {
  const q = req.query || {};

  // ── legacy call paths, kept working on purpose ──
  const legacyName = q.name;
  if (legacyName) {
    if (legacyName === 'adminAuth') return actionAdmin(req, res);
    if (legacyName === 'visits') return actionLog(req, res);
    return actionRoom(req, res, String(legacyName));
  }

  const action = String(q.a || '').slice(0, 20);
  switch (action) {
    case 'admin': return actionAdmin(req, res);
    case 'log': return actionLog(req, res);
    case 'trim': {
      // trim is the same handler with the action forced, so it needs a session
      if (typeof req.body === 'string') {
        try { req.body = Object.assign({}, JSON.parse(req.body || '{}'), { action: 'trim' }); } catch (e) { req.body = { action: 'trim' }; }
      } else {
        req.body = Object.assign({}, req.body || {}, { action: 'trim' });
      }
      return actionLog(req, res);
    }
    case 'room': return actionRoom(req, res, String(q.target || 'groupVoiceHub'));
    default:
      res.status(400).json({ ok: false, error: 'unknown action' });
  }
}
