// Settings the owner and admin can change on the dashboard. Stripe keys and
// passwords are NOT here: those live in environment variables.
const { query } = require('../db');
const { HttpError } = require('./util');

const DEFAULTS = {
  businessName: 'patty pay',
  priceCents: 500,
  boothOpen: true,
  onlinePayments: false,
  maxSelfQty: 10,
  maxGiftQty: 20,
  voucherMinutes: 15,
  pickupDays: 30,
};

// name -> check(value) returning the cleaned value or throwing.
const RULES = {
  businessName: (v) => {
    const s = String(v ?? '').trim();
    if (s.length < 1 || s.length > 40) throw new Error('1 to 40 characters');
    return s;
  },
  priceCents: (v) => intIn(v, 50, 10000),
  boothOpen: bool,
  onlinePayments: bool,
  maxSelfQty: (v) => intIn(v, 1, 50),
  maxGiftQty: (v) => intIn(v, 1, 100),
  voucherMinutes: (v) => intIn(v, 2, 120),
  pickupDays: (v) => intIn(v, 1, 365),
};
function intIn(v, min, max) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`a whole number from ${min} to ${max}`);
  return n;
}
function bool(v) {
  if (typeof v !== 'boolean') throw new Error('true or false');
  return v;
}

// Short cache so busy pages don't read settings on every request.
let cache = null;
let cachedAt = 0;

async function getSettings() {
  if (cache && Date.now() - cachedAt < 3000) return cache;
  const rows = await query('SELECT name, value FROM settings');
  const out = { ...DEFAULTS };
  for (const r of rows) {
    if (!(r.name in RULES)) continue;
    try {
      out[r.name] = RULES[r.name](JSON.parse(r.value));
    } catch {
      /* keep the default if a stored value is bad */
    }
  }
  cache = out;
  cachedAt = Date.now();
  return out;
}

async function updateSettings(patch, userId) {
  const clean = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (!(k in RULES)) throw new HttpError(400, `Unknown setting: ${k}`);
    try {
      clean[k] = RULES[k](v);
    } catch (err) {
      throw new HttpError(400, `${k} must be ${err.message}.`);
    }
  }
  for (const [k, v] of Object.entries(clean)) {
    await query(
      `INSERT INTO settings (name, value, updated_at, updated_by) VALUES (?, ?, NOW(), ?)
       ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = NOW(), updated_by = VALUES(updated_by)`,
      [k, JSON.stringify(v), userId],
    );
  }
  cache = null;
  return getSettings();
}

// The patty price change, old → new, for the activity list (like drinks).
const priceNote = (before, after) => `patty price ${before} → ${after} cents`;

module.exports = { getSettings, updateSettings, priceNote, DEFAULTS };
