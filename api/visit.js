import { verifyAdminToken } from './admin-auth.js';

// Same-origin visitor log for the app and the admin dashboard.
//
// The browser posts here, never to Base44 directly, so the shared key stays
// server-side. We record no IP address: the edge tells us the country and city,
// the browser tells us the device, and a random session id ties the pages of one
// visit together. Automation is flagged from the user agent (and from ?agent=1)
// so Safa can separate real readers from test runs.

const BASE = 'https://superagent-7ce6afb1.base44.app/functions/visitLog';
const KEY = process.env.VISIT_KEY || '';

function out(res, obj, status = 200) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(obj);
}

function trim(v, max = 120) {
  if (v === undefined || v === null) return '';
  return String(v).slice(0, max);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (req.method !== 'POST') { out(res, { ok: false, error: 'POST only' }, 405); return; }
  if (!KEY) { out(res, { ok: false, error: 'visit logging not configured' }, 503); return; }

  let body = {};
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  } catch (e) {
    out(res, { ok: false, error: 'bad json' }, 400);
    return;
  }

  const action = trim(body.action, 20) || 'record';
  const h = req.headers || {};

  if (action === 'list') {
    const tok = body.token || String(h.authorization || '').replace(/^Bearer\s+/i, '');
    if (!verifyAdminToken(tok)) { out(res, { ok: false, error: 'unauthorised' }, 401); return; }
  }

  // The edge is authoritative for place; the browser cannot fake its country.
  const country = trim(h['x-vercel-ip-country'] || '', 4);
  const cityRaw = h['x-vercel-ip-city'] || '';
  let city = '';
  try { city = trim(decodeURIComponent(cityRaw), 60); } catch (e) { city = trim(cityRaw, 60); }

  const payload = action === 'list'
    ? { action: 'list', limit: Math.min(parseInt(body.limit, 10) || 200, 500) }
    : {
        action: 'record',
        session_id: trim(body.session_id, 40),
        view: trim(body.view, 40),
        path: trim(body.path, 160),
        device: trim(body.device, 20),
        os: trim(body.os, 30),
        browser: trim(body.browser, 30),
        screen: trim(body.screen, 20),
        lang: trim(body.lang, 20),
        app_version: trim(body.app_version, 20),
        referrer: trim(body.referrer || h.referer || '', 160),
        agent: body.agent === true,
        new_session: body.new_session === true,
        country,
        city,
        ua: trim(h['user-agent'] || '', 220)
      };

  if (action === 'record' && !payload.session_id) {
    out(res, { ok: false, error: 'session_id required' }, 400);
    return;
  }

  try {
    const r = await fetch(BASE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-visit-key': KEY },
      body: JSON.stringify(payload)
    });
    const d = await r.json().catch(() => ({ ok: false, error: 'bad upstream reply' }));
    out(res, d, r.status === 200 ? 200 : (r.status >= 400 && r.status < 500 ? r.status : 502));
  } catch (e) {
    out(res, { ok: false, error: 'upstream unreachable' }, 502);
  }
}
