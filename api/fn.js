// Same-origin proxy for this app's Base44 backend functions
// (getAppConfig, islamicAiProxy, groupVoiceHub — Group Study rooms/chat).
// Why: some carriers fail to reach elara-c85c9ecb.base44.app directly,
// causing "Failed to fetch" on Room Hub / My Rooms / Join Room / AI chat
// even though the device has a working connection. Routing through the
// app's own domain fixes it — same pattern as the audio/text fixes.
import { checkAdminPassword, adminToken, isAdminRequest, dailyIpHash } from './admin-auth.js';

const ALLOWED = new Set(['getAppConfig', 'islamicAiProxy', 'groupVoiceHub', 'adminAuth', 'saveAppConfig']);
const BASE = 'https://elara-c85c9ecb.base44.app/functions/';

export default async function handler(req, res) {
  const name = req.query.name;

  // Admin login is answered here on our own domain, not forwarded to the
  // third-party Base44 host that some carriers block.
  if (name === 'adminAuth') {
    let b = req.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } }
    const pw = (b && b.password) || '';
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    if (!checkAdminPassword(pw)) { res.status(200).json({ authorized: false, error: 'Invalid password' }); return; }
    res.status(200).json({ authorized: true, token: adminToken() });
    return;
  }

  // Visitor log. Answered here on our own domain so the backend key stays
  // server-side, and hosted inside this existing function because the Hobby
  // plan caps a deployment at 12 serverless functions.
  if (name === 'visits') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    const KEY = process.env.VISIT_KEY || '';
    if (!KEY) { res.status(503).json({ ok: false, error: 'visit logging not configured' }); return; }
    let b = req.body;
    if (typeof b === 'string') { try { b = JSON.parse(b || '{}'); } catch (e) { b = {}; } }
    b = b || {};
    const action = String(b.action || 'record').slice(0, 20);
    const h = req.headers || {};

    if (action === 'list') {
      // accepts a body token, a bearer header, or the HttpOnly admin cookie
      if (!isAdminRequest(req, b.token)) { res.status(401).json({ ok: false, error: 'unauthorised' }); return; }
    }

    const country = String(h['x-vercel-ip-country'] || '').slice(0, 4);
    let city = '';
    try { city = decodeURIComponent(String(h['x-vercel-ip-city'] || '')).slice(0, 60); } catch (e) { city = String(h['x-vercel-ip-city'] || '').slice(0, 60); }
    const t = (v, n) => (v === undefined || v === null) ? '' : String(v).slice(0, n);

    if (action === 'trim') {
      if (!isAdminRequest(req, b.token)) { res.status(401).json({ ok: false, error: 'unauthorised' }); return; }
    }

    const payload = action === 'list'
      ? { action: 'list', limit: Math.min(parseInt(b.limit, 10) || 200, 500) }
      : action === 'trim'
      ? { action: 'trim' }
      : {
          action: 'record',
          session_id: t(b.session_id, 40),
          view: t(b.view, 40),
          path: t(b.path, 160),
          device: t(b.device, 20),
          os: t(b.os, 30),
          browser: t(b.browser, 30),
          screen: t(b.screen, 20),
          lang: t(b.lang, 20),
          app_version: t(b.app_version, 20),
          referrer: t(b.referrer || h.referer || '', 160),
          agent: b.agent === true,
          new_session: b.new_session === true,
          country,
          city,
          ip_hash: dailyIpHash(req),
          ua: t(h['user-agent'] || '', 220)
        };

    if (action === 'record' && !payload.session_id) {
      res.status(400).json({ ok: false, error: 'session_id required' });
      return;
    }

    try {
      const r = await fetch('https://superagent-7ce6afb1.base44.app/functions/visitLog', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-visit-key': KEY },
        body: JSON.stringify(payload)
      });
      const d = await r.json().catch(() => ({ ok: false, error: 'bad upstream reply' }));
      res.status(r.status === 200 ? 200 : (r.status >= 400 && r.status < 500 ? r.status : 502)).json(d);
    } catch (e) {
      res.status(502).json({ ok: false, error: 'upstream unreachable' });
    }
    return;
  }

  if (!ALLOWED.has(name)) {
    res.status(400).json({ ok: false, error: 'unknown function' });
    return;
  }
  try {
    const init = { method: req.method, headers: { 'Content-Type': 'application/json' } };
    if (req.method === 'POST') {
      init.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
    }
    const r = await fetch(BASE + name, init);
    const text = await r.text();
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.status(r.status);
    try { res.json(JSON.parse(text)); } catch { res.send(text); }
  } catch (e) {
    res.status(502).json({ ok: false, error: 'upstream fetch failed' });
  }
}
