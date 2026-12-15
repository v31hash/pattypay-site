// Dashboard API for the owner, developer and admin.
//   Everyone here: overview, settings, pool corrections.
//   Owner + developer: the full team screen (developer: view only), send
//     password reset links, sign everyone out, the system tab.
//   Admin: a team list, and delete cashiers.
//   Owner only: add people, invites, edit, change roles, pause, delete.
const os = require('node:os');
const express = require('express');
const config = require('../config');
const { query } = require('../db');
const { getSettings, updateSettings } = require('../lib/settings');
const { HttpError, clientIp, int, hashPassword, randomToken } = require('../lib/util');
const { requireRole, signOutUser, signOutEveryone } = require('../lib/sessions');
const accounts = require('../services/accounts');
const email = require('../services/email');
const pool = require('../services/pool');
const { paymentMode } = require('../services/stripe');

const { PERMS, FULL_NAME_SQL } = accounts;
const router = express.Router();
router.use(requireRole(...PERMS.dashboard));
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
const teamView = requireRole(...PERMS.teamView);
const teamManage = requireRole(...PERMS.teamManage);
const deleteUsers = requireRole(...PERMS.deleteUsers);
const resetLinks = requireRole(...PERMS.resetLinks);
const signOutAll = requireRole(...PERMS.signOutAll);
const system = requireRole(...PERMS.system);

const log = (actorId, note) => query("INSERT INTO ledger (type, actor_id, note) VALUES ('account', ?, ?)", [actorId, String(note).slice(0, 250)]);

const { abilities } = accounts;

router.get('/overview', async (req, res) => {
  const [settings, numbers, today, orders, activity] = await Promise.all([
    getSettings(),
    pool.poolNumbers(),
    pool.todayStats(),
    query(
      `SELECT o.id, o.channel, o.status, o.self_qty, o.gift_qty, o.amount_cents, o.created_at, o.paid_at, ${FULL_NAME_SQL('u')} AS recorded_by
         FROM orders o LEFT JOIN users u ON u.id = o.recorded_by
        WHERE o.status IN ('paid', 'refunded') ORDER BY COALESCE(o.paid_at, o.created_at) DESC LIMIT 50`,
    ),
    pool.recentActivity(50),
  ]);
  res.json({
    me: { name: req.user.name, role: req.user.role, email: req.user.email },
    can: abilities(req.user.role),
    settings,
    pool: numbers,
    today,
    orders,
    activity,
    currency: config.currency,
    paymentsReady: Boolean(paymentMode()),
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

// -- team (view)

router.get('/team', teamView, async (req, res) => {
  const [users, invites] = await Promise.all([
    query(
      `SELECT id, role, first_name, last_name, username, email, active, must_change_password, last_login_at, created_at
         FROM users WHERE deleted_at IS NULL ORDER BY active DESC, FIELD(role, 'owner', 'developer', 'admin', 'cashier'), first_name, last_name`,
    ),
    // Waiting-to-join is part of the owner's screen; admins don't see it.
    PERMS.teamSeeAll.includes(req.user.role) ? accounts.listInvites() : [],
  ]);
  res.json({
    users: users.map((u) => ({
      id: u.id,
      role: u.role,
      firstName: u.first_name,
      lastName: u.last_name,
      username: u.username,
      email: u.email,
      active: Boolean(u.active),
      mustChangePassword: Boolean(u.must_change_password),
      lastLoginAt: u.last_login_at,
      you: u.id === req.user.id,
      canDelete: !accounts.deleteRule(req.user, u),
    })),
    invites: invites.map((i) => ({ id: i.id, email: i.email, role: i.role, sentAt: i.sent_at, expiresAt: i.expires_at, expired: Boolean(i.expired), invitedBy: i.invited_by })),
    emailReady: email.configured(),
    inviteDays: accounts.INVITE_DAYS,
  });
});

// -- team (owner)

// Set the account up now: the owner chooses everything.
router.post('/users', teamManage, async (req, res) => {
  const b = req.body || {};
  if (!b.email) throw new HttpError(400, 'Enter their email address.');
  const id = await accounts.createUser({
    role: b.role,
    firstName: b.firstName,
    lastName: b.lastName,
    email: b.email,
    username: b.username,
    password: b.password,
    mustChange: b.mustChangePassword !== false,
  });
  await log(req.user.id, `added ${b.role} ${String(b.username).toLowerCase()}`);
  res.json({ ok: true, id });
});

// Email an invite: they choose their own name, username and password.
router.post('/invites', teamManage, async (req, res) => {
  const r = await accounts.createInvite({ email: req.body?.email, role: req.body?.role, invitedBy: req.user });
  await log(req.user.id, `invited ${req.body.role} ${String(req.body.email).toLowerCase()}`);
  // When email isn't set up, the owner gets the link to send themselves.
  res.json({ ok: true, emailed: r.sent, link: r.sent ? undefined : r.link });
});

router.post('/invites/:id/resend', teamManage, async (req, res) => {
  const r = await accounts.resendInvite(Number(req.params.id), req.user);
  res.json({ ok: true, emailed: r.sent, link: r.sent ? undefined : r.link });
});

router.post('/invites/:id/cancel', teamManage, async (req, res) => {
  await accounts.cancelInvite(Number(req.params.id));
  res.json({ ok: true });
});

// Edit name or email, change role, pause or unpause.
router.patch('/users/:id', teamManage, async (req, res) => {
  const id = Number(req.params.id);
  const [u] = await query('SELECT id, role, username, active FROM users WHERE id = ? AND deleted_at IS NULL', [id]);
  if (!u) throw new HttpError(404, 'No such account.');
  const { role, active, firstName, lastName, email: newEmail } = req.body || {};

  // Correct a name or add an email (username and password aren't changed here).
  if (firstName !== undefined || lastName !== undefined || newEmail !== undefined) {
    const [cur] = await query('SELECT first_name, last_name, email FROM users WHERE id = ?', [id]);
    const first = firstName !== undefined ? accounts.cleanName(firstName, 'first name') : cur.first_name;
    const last = lastName !== undefined ? accounts.cleanName(lastName, 'last name') : cur.last_name;
    const address = newEmail !== undefined ? accounts.cleanEmail(newEmail) : cur.email;
    await query('UPDATE users SET first_name = ?, last_name = ?, email = ? WHERE id = ?', [first, last, address, id]).catch((err) => {
      if (err.code === 'ER_DUP_ENTRY') throw new HttpError(409, 'Another account already uses that email.');
      throw err;
    });
    // An older reset link might have gone to the old address.
    if (address !== cur.email) await query('UPDATE password_resets SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL', [id]);
    const changed = [first !== cur.first_name || last !== cur.last_name ? 'name' : '', address !== cur.email ? 'email' : ''].filter(Boolean);
    if (changed.length) await log(req.user.id, `updated the ${changed.join(' and ')} of ${u.username}`);
  }

  if (role !== undefined && role !== u.role) {
    accounts.cleanRole(role);
    if (u.role === 'owner') await accounts.assertNotLastOwner(id);
    await query('UPDATE users SET role = ? WHERE id = ?', [role, id]);
    await signOutUser(id); // they sign in again with the new access
    await log(req.user.id, `changed ${u.username} from ${u.role} to ${role}`);
  }
  if (active !== undefined) {
    if (typeof active !== 'boolean') throw new HttpError(400, 'active must be true or false.');
    if (id === req.user.id && !active) throw new HttpError(400, "You can't pause your own account.");
    if (!active) await accounts.assertNotLastOwner(id);
    await query('UPDATE users SET active = ? WHERE id = ?', [active ? 1 : 0, id]);
    if (!active) await signOutUser(id);
    await log(req.user.id, `${active ? 'turned back on' : 'paused'} ${u.username}`);
  }
  res.json({ ok: true });
});

// Delete an account (owner: anyone but themselves; admin: cashiers).
// The row stays, so past sales and activity keep the person's name, but
// the email and username are freed up and it can never sign in again.
router.delete('/users/:id', deleteUsers, async (req, res) => {
  const id = Number(req.params.id);
  const [u] = await query(`SELECT id, role, username, ${FULL_NAME_SQL('users')} AS name FROM users WHERE id = ? AND deleted_at IS NULL`, [id]);
  if (!u) throw new HttpError(404, 'No such account.');
  const refused = accounts.deleteRule(req.user, u);
  if (refused) throw new HttpError(403, refused);
  if (u.role === 'owner') await accounts.assertNotLastOwner(id);
  await query(
    `UPDATE users SET active = 0, deleted_at = NOW(), email = NULL, username = ?, password_hash = ?, must_change_password = 0
      WHERE id = ?`,
    [`~deleted-${id}`, hashPassword(randomToken()), id],
  );
  await query('UPDATE password_resets SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL', [id]);
  await signOutUser(id);
  await log(req.user.id, `deleted ${u.role} ${u.username} (${u.name})`);
  res.json({ ok: true });
});

// -- team (owner + developer)

router.post('/users/:id/reset-link', resetLinks, async (req, res) => {
  const [u] = await query('SELECT id, username, email, first_name, active FROM users WHERE id = ? AND deleted_at IS NULL', [Number(req.params.id)]);
  if (!u || !u.active) throw new HttpError(404, 'No active account with that id.');
  const r = await accounts.sendResetLink(u);
  await log(req.user.id, `sent a password reset link to ${u.username}`);
  res.json({ ok: true, emailed: r.sent, link: r.sent ? undefined : r.link });
});

// Lost tablet or phone: sign every account out everywhere.
router.post('/signout-everyone', signOutAll, async (req, res) => {
  await signOutEveryone();
  await log(req.user.id, 'signed everyone out');
  res.json({ ok: true });
});

// -- system (owner + developer)

router.get('/system', system, async (req, res) => {
  const [[lastWebhook], [lastPaid], errors] = await Promise.all([
    query('SELECT type, received_at FROM stripe_events ORDER BY received_at DESC LIMIT 1'),
    query("SELECT MAX(paid_at) AS at FROM orders WHERE channel = 'online' AND status IN ('paid', 'refunded')"),
    query('SELECT at, method, path, message FROM error_log ORDER BY id DESC LIMIT 20'),
  ]);
  const ip = clientIp(req);
  res.json({
    app: { version: config.appVersion, node: process.version, env: config.env, uptimeMinutes: Math.round(process.uptime() / 60), host: os.hostname() },
    payments: {
      mode: paymentMode(),
      webhookConfigured: Boolean(config.stripeWebhookSecret),
      webhookUrl: `${config.publicOrigin}/api/stripe/webhook`,
      lastWebhook: lastWebhook || null,
      lastOnlineOrderAt: lastPaid?.at || null,
    },
    email: { configured: email.configured(), from: config.mailFrom || null, host: config.smtp.host || null },
    visitor: { yourIp: ip, looksLocal: /^(127\.|::1$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|f[cd])/i.test(ip), trustProxy: String(config.trustProxy) },
    errors,
  });
});

router.post('/system/test-email', system, async (req, res) => {
  if (!req.user.email) throw new HttpError(400, 'Add your own email under account first.');
  const r = await email.send({
    to: req.user.email,
    subject: 'Patty Pay test email',
    heading: 'Email works.',
    paragraphs: ['This is a test from the Patty Pay system tab. Invites and password resets will send the same way.'],
    button: 'Open the dashboard',
    link: `${config.publicOrigin}/admin`,
    footer: [],
  });
  if (!r.sent) throw new HttpError(502, r.reason === 'not_configured' ? 'Email is not set up yet (SMTP_HOST, SMTP_USER, SMTP_PASSWORD).' : 'Sending failed. See recent errors below.');
  res.json({ ok: true, to: req.user.email });
});

module.exports = router;
