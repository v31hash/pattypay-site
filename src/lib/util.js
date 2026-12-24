// Small shared helpers: hashing, random codes, errors, rate limits, time.
const crypto = require('node:crypto');
const config = require('../config');
const { query } = require('../db');

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

// Keyed hash: device ids, IPs and session ids are stored only as this.
const hmac = (value, purpose) =>
  crypto.createHmac('sha256', config.sessionSecret).update(`${purpose}:${value}`).digest('hex');

const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

// No 0/O or 1/I/L, so codes are easy to read aloud and type.
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function randomCode(len) {
  let out = '';
  for (let i = 0; i < len; i++) out += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  return out;
}

// Passwords: scrypt (built into Node, nothing to compile on the server).
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}
function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, salt, hash] = parts;
  const expected = Buffer.from(hash, 'base64url');
  const got = crypto.scryptSync(String(password), Buffer.from(salt, 'base64url'), expected.length, { N: Number(N), r: Number(r), p: Number(p) });
  return crypto.timingSafeEqual(got, expected);
}
// Used when the username doesn't exist, so the response takes as long.
const DUMMY_HASH = hashPassword(randomToken(12));

const clientIp = (req) => String(req.ip || req.socket?.remoteAddress || '0.0.0.0').replace(/^::ffff:/, '');
const ipHash = (req) => hmac(clientIp(req), 'ip');

// Fixed-window rate limit stored in MySQL, so it holds across app processes.
// If the server can't see visitors' real addresses (every request seems to
// come from 127.0.0.1), an IP limit would block everyone at once, so IP
// limits are skipped and a warning is logged. Fix TRUST_PROXY instead.
const LOCAL = /^(127\.|::1$|0\.0\.0\.0$)/;
let warned = false;

function rateLimit(name, max, windowSec, keyFn = clientIp) {
  return async (req, res, next) => {
    try {
      const key = keyFn(req);
      if (keyFn === clientIp && LOCAL.test(key)) {
        if (!warned) console.warn('rate limits by IP are off: every visitor looks like', key, '- see TRUST_PROXY in docs/DEPLOY-CPANEL.md');
        warned = true;
        return next();
      }
      const k = `${name}:${hmac(key, 'rl').slice(0, 40)}`;
      await query(
        `INSERT INTO rate_limits (k, hits, reset_at) VALUES (?, 1, NOW() + INTERVAL ? SECOND)
         ON DUPLICATE KEY UPDATE hits = IF(reset_at <= NOW(), 1, hits + 1),
                                 reset_at = IF(reset_at <= NOW(), NOW() + INTERVAL ? SECOND, reset_at)`,
        [k, windowSec, windowSec],
      );
      const [row] = await query('SELECT hits, TIMESTAMPDIFF(SECOND, NOW(), reset_at) AS wait FROM rate_limits WHERE k = ?', [k]);
      if (Math.random() < 0.01) query('DELETE FROM rate_limits WHERE reset_at < NOW() - INTERVAL 1 DAY').catch(() => {});
      if (row && row.hits > max) {
        res.set('Retry-After', String(Math.max(1, row.wait)));
        throw new HttpError(429, 'Too many tries. Please wait a moment and try again.');
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

// State-changing requests must come from our own pages (on top of
// SameSite cookies), which blocks cross-site form posts.
function sameOrigin(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  const referer = req.get('referer');
  const ok = origin ? origin === config.publicOrigin : referer ? referer.startsWith(`${config.publicOrigin}/`) : false;
  if (!ok) return res.status(403).json({ error: 'Request blocked (bad origin).' });
  next();
}

// UTC start of "today" in the booth's time zone, as 'YYYY-MM-DD HH:MM:SS'.
function dayStartUtc(tz = config.timezone, now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const localAsUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  const offset = localAsUtc - Math.floor(now.getTime() / 1000) * 1000;
  const midnight = Date.UTC(+parts.year, +parts.month - 1, +parts.day) - offset;
  return new Date(midnight).toISOString().slice(0, 19).replace('T', ' ');
}

// The next midnight in the booth's time zone (when today ends), same format.
function dayEndUtc(tz = config.timezone, now = new Date()) {
  const start = new Date(`${dayStartUtc(tz, now).replace(' ', 'T')}Z`);
  return dayStartUtc(tz, new Date(start.getTime() + 36 * 3600 * 1000));
}

// A date in the booth's time zone, as 'YYYY-MM-DD'.
function localYmd(d = new Date(), tz = config.timezone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(d));
}

// 'YYYY-MM-DD' plus n days.
function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// Days from a to b, counting both ('2026-12-27' to '2026-12-29' is 3).
function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000) + 1;
}

// UTC start of a booth-time-zone day ('YYYY-MM-DD'), same format as dayStartUtc.
function startUtcOf(ymd, tz = config.timezone) {
  return dayStartUtc(tz, new Date(`${ymd}T12:00:00Z`));
}

// A trimmed, lower-case email, or null when empty and not required.
// Throws a friendly 400 when it doesn't look like an email.
function cleanEmail(value, { required = false, label = 'Email' } = {}) {
  const email = String(value ?? '').trim().toLowerCase();
  if (!email) {
    if (required) throw new HttpError(400, `${label} is needed.`);
    return null;
  }
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new HttpError(400, `${label} doesn't look right.`);
  return email;
}

// sam@example.com -> s***@example.com (staff never see a full free-patty email).
const maskEmail = (email) => (email ? String(email).replace(/^(.)[^@]*/, '$1***') : null);

// Whole number between min and max, or throws a friendly 400.
function int(value, min, max, label) {
  const n = Number(value ?? 0);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${label} must be a whole number from ${min} to ${max}.`);
  return n;
}

module.exports = { HttpError, hmac, randomToken, randomCode, hashPassword, verifyPassword, DUMMY_HASH, clientIp, ipHash, rateLimit, sameOrigin, dayStartUtc, dayEndUtc, localYmd, addDays, daysBetween, startUtcOf, cleanEmail, maskEmail, int };
