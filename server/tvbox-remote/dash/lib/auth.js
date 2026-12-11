// Password login with a signed session cookie and a lockout after repeated failures.
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const COOKIE = 'tvbox_session';
const MAX_AGE = 30 * 24 * 3600; // seconds
const FAIL_LIMIT = 5;
const LOCK_MS = 5 * 60 * 1000;

function loadSecret(dataDir) {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const f = path.join(dataDir, 'session-secret');
  try { return fs.readFileSync(f, 'utf8').trim(); } catch {}
  const s = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(f, s, { mode: 0o600 });
  return s;
}

function createAuth({ password, dataDir }) {
  if (!password || password.length < 12) throw new Error('DASH_PASS must be set (12+ characters)');
  const secret = loadSecret(dataDir);
  const failures = new Map(); // ip -> { count, until }
  const sign = (v) => crypto.createHmac('sha256', secret).update(v).digest('base64url');

  function cookieValue() {
    const exp = Math.floor(Date.now() / 1000) + MAX_AGE;
    return `${exp}.${sign(String(exp))}`;
  }
  function isAuthed(req) {
    const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
    if (!m) return false;
    const [exp, mac] = m[1].split('.');
    if (!exp || !mac || +exp < Date.now() / 1000) return false;
    const want = Buffer.from(sign(exp));
    const got = Buffer.from(mac);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  }
  function clientIp(req) {
    // X-Forwarded-For is only trusted on the listener behind `tailscale serve`; on the plain-HTTP
    // listener a client could send any value, so the socket address is used there.
    if (req.viaPlain) return String(req.socket.remoteAddress || '');
    // tailscale serve appends the real client address, so use the last entry (earlier ones can be
    // supplied by the client itself).
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    return xff.length ? xff[xff.length - 1] : String(req.socket.remoteAddress || '');
  }
  // Rate limiting:
  // - Devices that signed in before carry a signed "trusted device" cookie (90 days, tied to the
  //   current password, cleared on sign-out). They skip the shared budget, so nobody can lock the
  //   owner out by flooding wrong passwords, but have their own lockout after 10 wrong passwords.
  // - Unknown devices share one small budget of password checks (token bucket: burst 10, then one
  //   every 4 s, ~15/min). When it's empty, attempts are refused without checking the password, so
  //   guessing stays capped however many addresses are used. Trade-off: a brand-new device waits
  //   during an active flood (restarting the container resets the budget).
  // - Plus a per-address lockout after 5 wrong passwords.
  const DEVICE_COOKIE = 'tvbox_device';
  const DEVICE_AGE = 90 * 24 * 3600;
  const DEVICE_FAIL_LIMIT = 10;
  // Changing DASH_PASS invalidates every device token.
  const pwTag = crypto.createHash('sha256').update(`tvbox-device:${password}`).digest('hex').slice(0, 16);
  const BUCKET_MAX = 10;
  const REFILL_MS = 4000;
  const bucket = { tokens: BUCKET_MAX, at: Date.now() };
  const lockMsg = (until) => `Too many wrong passwords. Try again in ${Math.ceil((until - Date.now()) / 60000)} min.`;
  function deviceCookie() {
    const id = crypto.randomBytes(12).toString('base64url');
    return `${id}.${sign(`device:${pwTag}:${id}`)}`;
  }
  // Returns the device id of a valid trusted-device cookie, else null.
  function trustedDevice(req) {
    const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${DEVICE_COOKIE}=([^;]+)`));
    if (!m) return null;
    const [id, mac] = m[1].split('.');
    if (!id || !mac) return null;
    const want = Buffer.from(sign(`device:${pwTag}:${id}`));
    const got = Buffer.from(mac);
    return want.length === got.length && crypto.timingSafeEqual(want, got) ? id : null;
  }
  function takeToken() {
    const now = Date.now();
    bucket.tokens = Math.min(BUCKET_MAX, bucket.tokens + (now - bucket.at) / REFILL_MS);
    bucket.at = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }
  function tryLogin(req, given) {
    const now = Date.now();
    const device = trustedDevice(req);
    const key = device ? `device:${device}` : clientIp(req);
    const limit = device ? DEVICE_FAIL_LIMIT : FAIL_LIMIT;
    const f = failures.get(key) || { count: 0, until: 0 };
    if (f.until > now) return { ok: false, error: lockMsg(f.until) };
    if (!device && !takeToken()) return { ok: false, error: 'Too many sign-in attempts right now. Try again in a minute.' };
    const a = crypto.createHash('sha256').update(String(given || '')).digest();
    const b = crypto.createHash('sha256').update(password).digest();
    if (crypto.timingSafeEqual(a, b)) { failures.delete(key); return { ok: true }; }
    f.count += 1;
    if (f.count >= limit) { f.until = now + LOCK_MS; f.count = 0; }
    failures.set(key, f);
    return { ok: false, error: 'Wrong password.' };
  }
  const setCookie = (secure) => {
    const flags = `Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
    return [`${COOKIE}=${cookieValue()}; ${flags}; Max-Age=${MAX_AGE}`, `${DEVICE_COOKIE}=${deviceCookie()}; ${flags}; Max-Age=${DEVICE_AGE}`];
  };
  // Signing out also drops the trusted-device token.
  const clearCookie = () => [`${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`, `${DEVICE_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`];
  return { isAuthed, tryLogin, setCookie, clearCookie };
}

module.exports = { createAuth };
