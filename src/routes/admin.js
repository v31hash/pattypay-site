// Dashboard for the owner and the admin. Managing accounts and signing
// everyone out is for the owner only.
const express = require('express');
const config = require('../config');
const { query } = require('../db');
const { getSettings, updateSettings } = require('../lib/settings');
const { HttpError, hashPassword, clientIp, int } = require('../lib/util');
const { requireRole, signOutUser, signOutEveryone } = require('../lib/sessions');
const { checkNewPassword, cleanUsername } = require('./auth');
const pool = require('../services/pool');
const { paymentMode } = require('../services/stripe');

const router = express.Router();
router.use(requireRole('owner', 'admin'));
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
const ownerOnly = requireRole('owner');

router.get('/overview', async (req, res) => {
  const [settings, numbers, today, orders, activity] = await Promise.all([
    getSettings(),
    pool.poolNumbers(),
    pool.todayStats(),
    query(
      `SELECT o.id, o.channel, o.status, o.self_qty, o.gift_qty, o.amount_cents, o.created_at, o.paid_at, u.name AS recorded_by
         FROM orders o LEFT JOIN users u ON u.id = o.recorded_by
        WHERE o.status IN ('paid', 'refunded') ORDER BY COALESCE(o.paid_at, o.created_at) DESC LIMIT 50`,
    ),
    pool.recentActivity(50),
  ]);
  res.json({
    settings,
    pool: numbers,
    today,
    orders,
    activity,
    currency: config.currency,
    payments: {
      mode: paymentMode(),
      webhookConfigured: Boolean(config.stripeWebhookSecret),
      webhookUrl: `${config.publicOrigin}/api/stripe/webhook`,
    },
    // Lets you check the server sees visitors' real addresses (rate limits
    // depend on it). It should be your own public IP, not 127.0.0.1.
    yourIp: clientIp(req),
  });
});

router.patch('/settings', async (req, res) => {
  const patch = req.body || {};
  if (patch.onlinePayments === true && !paymentMode()) {
    throw new HttpError(400, 'Add STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET in cPanel first, then restart the app.');
  }
  const settings = await updateSettings(patch, req.user.id);
  await query("INSERT INTO ledger (type, actor_id, note) VALUES ('settings', ?, ?)", [req.user.id, Object.keys(patch).join(', ').slice(0, 250)]);
  res.json({ settings });
});

router.post('/adjust', async (req, res) => {
  const patties = int(req.body?.patties, -500, 500, 'The change');
  const note = String(req.body?.note || '').trim();
  if (!patties) throw new HttpError(400, 'Enter how many patties to add or remove.');
  if (note.length < 3 || note.length > 200) throw new HttpError(400, 'Say why (3 to 200 characters).');
  res.json(await pool.adjust({ patties, note, actorId: req.user.id }));
});

// ---------------------------------------------------------------- accounts (owner)

router.get('/users', ownerOnly, async (req, res) => {
  const users = await query('SELECT id, role, name, username, active, last_login_at, created_at FROM users ORDER BY active DESC, role, name');
  res.json({ users: users.map((u) => ({ ...u, you: u.id === req.user.id })) });
});

router.post('/users', ownerOnly, async (req, res) => {
  const role = String(req.body?.role || '');
  if (!['admin', 'cashier'].includes(role)) throw new HttpError(400, 'Role must be admin or cashier.');
  const name = String(req.body?.name || '').trim();
  const username = cleanUsername(req.body?.username);
  if (!name || name.length > 60) throw new HttpError(400, 'Enter a name.');
  if (!/^[a-z0-9._-]{3,60}$/.test(username)) throw new HttpError(400, 'Usernames are 3 to 60 letters, numbers, dots, dashes or underscores.');
  checkNewPassword(req.body?.password);
  try {
    const r = await query('INSERT INTO users (role, name, username, password_hash) VALUES (?, ?, ?, ?)', [role, name, username, hashPassword(req.body.password)]);
    await query("INSERT INTO ledger (type, actor_id, note) VALUES ('account', ?, ?)", [req.user.id, `added ${role} ${username}`]);
    res.json({ ok: true, id: r.insertId });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') throw new HttpError(409, 'That username is taken.');
    throw err;
  }
});

router.patch('/users/:id', ownerOnly, async (req, res) => {
  const id = Number(req.params.id);
  const [u] = await query('SELECT id, role, username FROM users WHERE id = ?', [id]);
  if (!u) throw new HttpError(404, 'No such account.');
  if (u.role === 'owner') throw new HttpError(400, 'Change your own password from the Account tab.');
  const { name, password, active } = req.body || {};
  if (name !== undefined) {
    const n = String(name).trim();
    if (!n || n.length > 60) throw new HttpError(400, 'Enter a name.');
    await query('UPDATE users SET name = ? WHERE id = ?', [n, id]);
  }
  if (password !== undefined) {
    checkNewPassword(password);
    await query('UPDATE users SET password_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?', [hashPassword(password), id]);
  }
  if (active !== undefined) {
    if (typeof active !== 'boolean') throw new HttpError(400, 'active must be true or false.');
    await query('UPDATE users SET active = ? WHERE id = ?', [active ? 1 : 0, id]);
  }
  if (password !== undefined || active === false) await signOutUser(id);
  await query("INSERT INTO ledger (type, actor_id, note) VALUES ('account', ?, ?)", [
    req.user.id,
    `updated ${u.username}${password !== undefined ? ', new password' : ''}${active === false ? ', paused' : active === true ? ', active' : ''}`,
  ]);
  res.json({ ok: true });
});

// Lost tablet or phone: sign every account out everywhere.
router.post('/signout-everyone', ownerOnly, async (req, res) => {
  await signOutEveryone();
  await query("INSERT INTO ledger (type, actor_id, note) VALUES ('account', ?, 'signed everyone out')", [req.user.id]);
  res.json({ ok: true });
});

module.exports = router;
