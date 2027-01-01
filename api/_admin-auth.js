import crypto from 'crypto';

// Admin login for admin.html, served from our own domain.
//
// History: this file used to carry the salt, the password hash and an HMAC
// signing key in plain sight. The repository is public, so all three were
// readable by anyone. They now live only in Vercel environment variables
// (ADMIN_PASS_STORED) and nothing secret is committed here.
//
// ADMIN_PASS_STORED format: pbkdf2$<iterations>$<saltHex>$<hashHex>
// PBKDF2 rather than a plain hash so a leaked value is expensive to attack.
// The session token is signed with a key DERIVED from that secret, so rotating
// the passphrase also rotates every outstanding token.
//
// v189 hardening:
//   - 5 failed attempts per 15 minutes per client, then 429 with retryAfter
//   - access token lives 15 minutes, with a 12 hour refresh cookie behind it
//   - cookies are HttpOnly, Secure, SameSite=Strict, Path=/
//   - constant-time compare on the password hash
//
// Honest limit: the attempt counter is in memory, so it is per server instance.
// A patient attacker spread across instances gets more tries than the number
// suggests. A durable counter needs a store, which is why the visitor log
// exists as a possible home for it later.

const DEFAULT_ITER = 210000;
const ACCESS_TTL_SEC = 15 * 60;
const REFRESH_TTL_SEC = 12 * 60 * 60;
const MAX_FAILS = 5;
const WINDOW_MS = 15 * 60 * 1000;

const ACCESS_COOKIE = 'nq_adm';
const REFRESH_COOKIE = 'nq_adm_r';

function storedHash() {
  return process.env.ADMIN_PASS_STORED || '';
}

// The salt used for throttling keys and daily IP hashing. Derived from the
// secret, never committed, and stable until the passphrase rotates.
function derivedSalt() {
  return crypto.createHash('sha256').update('nq-salt-v1|' + storedHash()).digest('hex');
}

// A daily rotating fingerprint of a client, so repeat visits can be counted as
// one person within a day without ever storing the address. The date is part of
// the hash, so yesterday's value cannot be matched to today's.
export function dailyIpHash(req, day) {
  const h = (req && req.headers) || {};
  const fwd = String(h['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = fwd || String(h['x-real-ip'] || '') || 'unknown';
  const stamp = day || new Date().toISOString().slice(0, 10);
  return crypto.createHash('sha256').update(ip + '|' + derivedSalt() + '|' + stamp).digest('hex').slice(0, 32);
}

export function isConfigured() {
  return storedHash().length > 0;
}

export function checkAdminPassword(pw) {
  const stored = storedHash();
  if (!stored) return false;
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iter = parseInt(parts[1], 10) || DEFAULT_ITER;
  let salt;
  let want;
  try {
    salt = Buffer.from(parts[2], 'hex');
    want = Buffer.from(parts[3], 'hex');
  } catch (e) {
    return false;
  }
  if (!want.length) return false;
  try {
    const got = crypto.pbkdf2Sync(String(pw || ''), salt, iter, want.length, 'sha256');
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch (e) {
    return false;
  }
}

function signingKey() {
  return crypto.createHash('sha256').update('nq-token-v1|' + storedHash()).digest();
}

export function adminToken(ttlSeconds) {
  const exp = Date.now() + (ttlSeconds || ACCESS_TTL_SEC) * 1000;
  const payload = Buffer.from(JSON.stringify({ exp: exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', signingKey()).update(payload).digest('base64url');
  return payload + '.' + sig;
}

export function verifyAdminToken(tok) {
  if (!tok || typeof tok !== 'string' || tok.indexOf('.') < 0) return false;
  const i = tok.lastIndexOf('.');
  const payload = tok.slice(0, i);
  const sig = tok.slice(i + 1);
  let want;
  try {
    want = crypto.createHmac('sha256', signingKey()).update(payload).digest('base64url');
  } catch (e) {
    return false;
  }
  const a = Buffer.from(sig);
  const b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const d = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof d.exp === 'number' && Date.now() < d.exp;
  } catch (e) {
    return false;
  }
}

// ── cookies ────────────────────────────────────────────────────────────────
function parseCookies(req) {
  const raw = (req && req.headers && req.headers.cookie) || '';
  const out = {};
  raw.split(';').forEach(function (part) {
    const i = part.indexOf('=');
    if (i < 0) return;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function cookie(name, value, maxAge) {
  return name + '=' + encodeURIComponent(value) +
    '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + maxAge;
}

function setSessionCookies(res, access, refresh) {
  const list = [cookie(ACCESS_COOKIE, access, ACCESS_TTL_SEC)];
  if (refresh) list.push(cookie(REFRESH_COOKIE, refresh, REFRESH_TTL_SEC));
  res.setHeader('Set-Cookie', list);
}

// Anything holding a valid admin session: a token in the body, a bearer header,
// or either cookie. Shared so the visitor log accepts the same session.
export function isAdminRequest(req, bodyToken) {
  const tok = bodyToken || '';
  if (tok && verifyAdminToken(tok)) return true;
  const h = (req && req.headers) || {};
  const bearer = String(h.authorization || '').replace(/^Bearer\s+/i, '');
  if (bearer && verifyAdminToken(bearer)) return true;
  const c = parseCookies(req);
  if (c[ACCESS_COOKIE] && verifyAdminToken(c[ACCESS_COOKIE])) return true;
  return false;
}

// ── throttling ─────────────────────────────────────────────────────────────
const attempts = new Map(); // key -> { count, until }

function clientKey(req) {
  const h = (req && req.headers) || {};
  const fwd = String(h['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = fwd || String(h['x-real-ip'] || '') || 'unknown';
  return crypto.createHash('sha256').update(ip + '|' + derivedSalt()).digest('hex').slice(0, 32);
}

function throttleState(key) {
  const now = Date.now();
  const e = attempts.get(key);
  if (!e) return { count: 0, until: 0 };
  if (e.until && now >= e.until) { attempts.delete(key); return { count: 0, until: 0 }; }
  return e;
}

function noteFailure(key) {
  const now = Date.now();
  const e = throttleState(key);
  const count = (e.count || 0) + 1;
  const until = count >= MAX_FAILS ? now + WINDOW_MS : (e.until || 0);
  attempts.set(key, { count: count, until: until });
  return { count: count, until: until };
}

function clearFailures(key) { attempts.delete(key); }

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method !== 'POST') {
    res.status(405).json({ ok: false, error: 'POST only' });
    return;
  }
  if (!isConfigured()) {
    // Fail closed and say so, rather than ever accepting a guess.
    res.status(503).json({ authorized: false, error: 'Admin auth not configured' });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  body = body || {};
  const key = clientKey(req);

  // Refresh: trade the long refresh cookie for a fresh 15 minute access token.
  if (body.refresh === true || body.action === 'refresh') {
    const c = parseCookies(req);
    if (!verifyAdminToken(c[REFRESH_COOKIE])) {
      res.status(401).json({ authorized: false, error: 'Session expired, sign in again' });
      return;
    }
    const access = adminToken(ACCESS_TTL_SEC);
    setSessionCookies(res, access, null);
    res.status(200).json({ authorized: true, token: access, expiresIn: ACCESS_TTL_SEC });
    return;
  }

  const state = throttleState(key);
  if (state.until && Date.now() < state.until) {
    const retryAfter = Math.max(1, Math.ceil((state.until - Date.now()) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ authorized: false, error: 'Too many attempts', retryAfter: retryAfter });
    return;
  }

  const pw = body.password || '';
  if (!checkAdminPassword(pw)) {
    const after = noteFailure(key);
    if (after.until && Date.now() < after.until) {
      const retryAfter = Math.max(1, Math.ceil((after.until - Date.now()) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({ authorized: false, error: 'Too many attempts', retryAfter: retryAfter });
      return;
    }
    res.status(200).json({
      authorized: false,
      error: 'Invalid password',
      attemptsLeft: Math.max(0, MAX_FAILS - after.count)
    });
    return;
  }

  clearFailures(key);
  const access = adminToken(ACCESS_TTL_SEC);
  const refresh = adminToken(REFRESH_TTL_SEC);
  setSessionCookies(res, access, refresh);
  res.status(200).json({ authorized: true, token: access, expiresIn: ACCESS_TTL_SEC });
}
