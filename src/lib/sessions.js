// Sign-in sessions stored in MySQL. The browser holds only a random token
// in an HttpOnly cookie; the database stores a keyed hash of it, so a
// database dump can't be turned back into working cookies.
const config = require('../config');
const { query } = require('../db');
const { hmac, randomToken } = require('./util');

const COOKIE = config.secureCookies ? '__Host-pp_sid' : 'pp_sid';
const DEVICE_COOKIE = config.secureCookies ? '__Host-pp_dev' : 'pp_dev';

// Seconds. Cashiers stay signed in for a shift on the register tablet.
const LIFETIME = {
  owner: { absolute: 12 * 3600, idle: 2 * 3600 },
  developer: { absolute: 12 * 3600, idle: 2 * 3600 },
  admin: { absolute: 12 * 3600, idle: 2 * 3600 },
  cashier: { absolute: 14 * 3600, idle: 14 * 3600 },
};

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    try {
      out[k] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      /* ignore a malformed cookie */
    }
  }
  return out;
}

function setCookie(res, name, value, { maxAge, sameSite = 'Strict' }) {
  const bits = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', `SameSite=${sameSite}`, `Max-Age=${maxAge}`];
  if (config.secureCookies) bits.push('Secure');
  res.append('Set-Cookie', bits.join('; '));
}

async function createSession(res, user) {
  const life = LIFETIME[user.role];
  const token = randomToken(32);
  await query(
    `INSERT INTO sessions (id, user_id, created_at, last_seen, expires_at, idle_seconds)
     VALUES (?, ?, NOW(), NOW(), NOW() + INTERVAL ? SECOND, ?)`,
    [hmac(token, 'sess'), user.id, life.absolute, life.idle],
  );
  setCookie(res, COOKIE, token, { maxAge: life.absolute });
  if (Math.random() < 0.05) query('DELETE FROM sessions WHERE expires_at < NOW()').catch(() => {});
}

async function destroySession(req, res) {
  const token = parseCookies(req)[COOKIE];
  if (token) await query('DELETE FROM sessions WHERE id = ?', [hmac(token, 'sess')]);
  setCookie(res, COOKIE, '', { maxAge: 0 });
}

const signOutUser = (userId) => query('DELETE FROM sessions WHERE user_id = ?', [userId]);
const signOutEveryone = () => query('DELETE FROM sessions');

// Middleware: sets req.user when the cookie matches a live session of an
// active account. Checks the account on every request, so a deactivated
// user loses access immediately.
async function attachUser(req, res, next) {
  try {
    const token = parseCookies(req)[COOKIE];
    if (!token || token.length > 100) return next();
    const id = hmac(token, 'sess');
    const [row] = await query(
      `SELECT s.id AS sid, TIMESTAMPDIFF(SECOND, s.last_seen, NOW()) AS idle_for, s.idle_seconds,
              u.id, u.role, u.first_name, u.last_name, u.username, u.email, u.must_change_password, u.can_menu
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id = ? AND s.expires_at > NOW() AND u.active = 1`,
      [id],
    );
    if (!row || row.idle_for > row.idle_seconds) return next();
    if (row.idle_for > 60) await query('UPDATE sessions SET last_seen = NOW() WHERE id = ?', [id]);
    req.user = {
      id: row.id,
      role: row.role,
      firstName: row.first_name,
      lastName: row.last_name,
      name: [row.first_name, row.last_name].filter(Boolean).join(' '),
      username: row.username,
      email: row.email,
      mustChangePassword: Boolean(row.must_change_password),
      canMenu: Boolean(row.can_menu),
      sid: row.sid,
    };
    next();
  } catch (err) {
    next(err);
  }
}

// Also holds back anyone who must choose a new password first.
const requireRole = (...roles) => (req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'Please sign in.' });
  if (req.user.mustChangePassword) return res.status(403).json({ error: 'Choose a new password first.', mustChangePassword: true });
  if (!roles.includes(req.user.role)) return res.status(403).json({ error: "Your account can't do that." });
  next();
};

// Anonymous random id for "one free patty at a time per phone".
function deviceId(req, res) {
  let id = parseCookies(req)[DEVICE_COOKIE];
  if (!id || !/^[A-Za-z0-9_-]{20,64}$/.test(id)) {
    id = randomToken(18);
    setCookie(res, DEVICE_COOKIE, id, { maxAge: 400 * 86400, sameSite: 'Lax' });
  }
  return hmac(id, 'device');
}

module.exports = { createSession, destroySession, signOutUser, signOutEveryone, attachUser, requireRole, deviceId };
