/* -----------------------------------------------------------------------
  DASHBOARD-API
  ------------------------------------------------------------------------ */
// Dashboard API for the owner, developer and admin.
//   Everyone here: overview, receipts, settings, pool corrections.
//   Owner + developer: the full team screen, add people, invites, edit,
//     change roles, pause, delete (the developer: not the owner's own
//     account), password reset links, sign everyone out, the system tab.
//   Owner, developer, and admins with the menu & stock privilege: profit,
//     break even, events and other costs.
//   Admin: a team list, and delete cashiers.
const os = require('node:os');
const express = require('express');
const config = require('../config');
const { query } = require('../db');
const { getSettings, updateSettings, priceNote } = require('../lib/settings');
const { HttpError, clientIp, int, hashPassword, randomToken } = require('../lib/util');
const { requireRole, signOutUser, signOutEveryone } = require('../lib/sessions');
const accounts = require('../services/accounts');
const email = require('../services/email');
const pool = require('../services/pool');
const stock = require('../services/stock');
const receipts = require('../services/receipts');
const tap = require('../services/tap');
const money = require('../services/money');
const offers = require('../services/offers');
const { paymentMode, saveStripeReceipt, receiptNoOf } = require('../services/stripe');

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
const moneyOnly = (req, res, next) => {
  if (!accounts.canEditMenu(req.user)) throw new HttpError(403, 'Only the owner, or someone with the menu & stock privilege, sees the money numbers.');
  next();
};
const idOf = (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) throw new HttpError(404, 'Not found.');
  return id;
};

const log = (actorId, note) => query("INSERT INTO ledger (type, actor_id, note) VALUES ('account', ?, ?)", [actorId, String(note).slice(0, 250)]);

const { abilities } = accounts;

/* ---------- ACTIVITY ---------- */
// Show more and the type buttons: 50 at a time, older than ?before, or new
// since ?after, of one kind.
router.get('/activity', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const kind = pool.ACTIVITY_KINDS[req.query.kind] ? String(req.query.kind) : 'all';
  const id = (v) => (/^\d{1,12}$/.test(String(v || '')) ? Number(v) : null);
  const before = id(req.query.before);
  const after = id(req.query.after);
  const [rows, total] = await Promise.all([pool.activityPage({ kind, before, after, limit: 50 }), pool.activityCount(kind)]);
  res.json({ kind, activity: rows, total, more: !after && rows.length === 50 });
});

/* ---------- OVERVIEW ---------- */
router.get('/overview', async (req, res) => {
  const [settings, numbers, today, activity, lowStock] = await Promise.all([
    getSettings(),
    pool.poolNumbers(),
    pool.todayStats(),
    pool.recentActivity(50),
    stock.lowStock(),
  ]);
  res.json({
    me: { name: req.user.name, role: req.user.role, email: req.user.email },
    can: abilities(req.user),
    settings,
    pool: numbers,
    today,
    activity,
    currency: config.currency,
    paymentsReady: Boolean(paymentMode()),
    lowStock,
  });
});

/* ---------- RECEIPTS ---------- */
// The last 50, or a search: R-1044, 1044, Stripe's receipt number, a
// payment id or a pickup code.
router.get('/receipts', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ receipts: await receipts.list(req.query.q), tapToCheck: await tap.openCount(), currency: config.currency });
});

router.get('/receipts/:no', async (req, res) => {
  const no = Number(String(req.params.no).replace(/^r-?/i, ''));
  if (!Number.isInteger(no) || no < 1) throw new HttpError(404, 'No such receipt.');
  const r = await receipts.detail(no, { refreshStripe: saveStripeReceipt });
  if (!r) throw new HttpError(404, 'No such receipt.');
  res.set('Cache-Control', 'no-store');
  res.json({ ...r, currency: config.currency });
});

/* ---------- TAP-PAYMENTS-TO-CHECK ---------- */
// Tap payments that didn't match a sale on their own. Everyone on the
// dashboard sees them; only the owner and admins link or set them aside.
const canDecide = (u) => ['owner', 'developer', 'admin'].includes(u.role);

router.get('/tap-payments', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const payments = await tap.toCheck();
  // Stripe's receipt number, to compare with the Stripe dashboard: asked
  // for a few at a time, then saved.
  for (const p of payments.filter((x) => !x.stripeReceiptNo).slice(0, 6)) {
    try {
      p.stripeReceiptNo = await receiptNoOf(p.id);
      await tap.saveReceiptNo(p.id, p.stripeReceiptNo);
    } catch (err) {
      console.warn('stripe receipt lookup failed:', err.message);
    }
  }
  res.json({ payments, canDecide: canDecide(req.user), currency: config.currency });
});

router.post('/tap-payments/:id/link', async (req, res) => {
  if (!canDecide(req.user)) throw new HttpError(403, 'Only the owner or an admin can link tap payments.');
  const orderId = String(req.body?.orderId || '');
  const anyway = req.body?.anyway === true;
  const why = typeof req.body?.why === 'string' ? req.body.why : '';
  const restCash = req.body?.restCash === true;
  const r = await tap.link(String(req.params.id), orderId, req.user.id, { anyway, why, restCash });
  saveStripeReceipt(orderId, String(req.params.id)).catch((err) => console.warn('stripe receipt save failed:', err.message));
  res.json({ ok: true, receipt: receipts.receiptNo(r.receiptNo), diffCents: r.diffCents, splitCashCents: r.splitCashCents });
});

router.post('/tap-payments/:id/ignore', async (req, res) => {
  if (!canDecide(req.user)) throw new HttpError(403, 'Only the owner or an admin can set tap payments aside.');
  await tap.ignore(String(req.params.id), req.user.id);
  res.json({ ok: true });
});

/* ---------- MONEY ---------- */
// Profit and break even for today, an event or this month.
router.get('/money', moneyOnly, async (req, res) => {
  res.json(await money.summary(String(req.query.view || 'today')));
});

// Events and other costs (settings tab).
router.get('/costs', moneyOnly, async (req, res) => {
  res.json(await money.listCosts());
});
router.post('/events', moneyOnly, async (req, res) => {
  res.json(await money.saveEvent(null, req.body || {}, req.user));
});
router.patch('/events/:id', moneyOnly, async (req, res) => {
  res.json(await money.saveEvent(idOf(req), req.body || {}, req.user));
});
router.delete('/events/:id', moneyOnly, async (req, res) => {
  res.json(await money.deleteEvent(idOf(req), req.user));
});
router.post('/costs', moneyOnly, async (req, res) => {
  res.json(await money.saveCost(null, req.body || {}, req.user));
});
router.patch('/costs/:id', moneyOnly, async (req, res) => {
  res.json(await money.saveCost(idOf(req), req.body || {}, req.user));
});
router.delete('/costs/:id', moneyOnly, async (req, res) => {
  res.json(await money.deleteCost(idOf(req), req.user));
});

/* ---------- OFFERS ---------- */
// Set up by the owner, developer and anyone with the menu & stock privilege.
const menuOnly = (req, res, next) => {
  if (!accounts.canEditMenu(req.user)) throw new HttpError(403, 'Only the owner, or someone with the menu & stock privilege, can change offers.');
  next();
};
router.get('/offers', menuOnly, async (req, res) => {
  const [list, drinks, events] = await Promise.all([
    offers.list(),
    query('SELECT id, brand, flavour, price_cents, on_sale, stock FROM drinks ORDER BY brand, flavour'),
    money.listEvents(),
  ]);
  const s = await getSettings();
  res.json({
    offers: list,
    pattyCents: s.priceCents,
    drinks: drinks.map((d) => ({ id: d.id, name: `${d.brand} ${d.flavour}`, priceCents: d.price_cents, onSale: Boolean(d.on_sale), stock: d.stock, caseSize: d.case_size || null })),
    events,
  });
});
router.post('/offers', menuOnly, async (req, res) => {
  res.json(await offers.save(null, req.body || {}, req.user));
});
router.patch('/offers/:id', menuOnly, async (req, res) => {
  res.json(await offers.save(idOf(req), req.body || {}, req.user));
});
router.post('/offers/:id/active', menuOnly, async (req, res) => {
  res.json(await offers.setActive(idOf(req), Boolean(req.body && req.body.active), req.user));
});
router.delete('/offers/:id', menuOnly, async (req, res) => {
  res.json(await offers.remove(idOf(req), req.user));
});

/* ---------- SETTINGS-AND-POOL ---------- */
router.patch('/settings', async (req, res) => {
  const patch = req.body || {};
  // The price lives on the menu & stock tab now, behind its privilege.
  if (patch.priceCents !== undefined && !accounts.canEditMenu(req.user)) throw new HttpError(403, 'Changing the price needs the menu & stock privilege.');
  if (patch.onlinePayments === true && !paymentMode()) {
    throw new HttpError(400, 'Add STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET in cPanel first, then restart the app.');
  }
  const before = await getSettings();
  const settings = await updateSettings(patch, req.user.id);
  // The patty price shows old → new; other settings by name.
  const changed = Object.keys(patch).map((k) => (k === 'priceCents' ? (settings.priceCents !== before.priceCents ? priceNote(before.priceCents, settings.priceCents) : null) : k)).filter(Boolean);
  if (changed.length) await query("INSERT INTO ledger (type, actor_id, note) VALUES ('settings', ?, ?)", [req.user.id, changed.join(', ').slice(0, 250)]);
  res.json({ settings });
});

router.post('/adjust', async (req, res) => {
  const patties = int(req.body?.patties, -500, 500, 'The change');
  const note = String(req.body?.note || '').trim();
  if (!patties) throw new HttpError(400, 'Enter how many patties to add or remove.');
  if (note.length < 3 || note.length > 200) throw new HttpError(400, 'Say why (3 to 200 characters).');
  res.json(await pool.adjust({ patties, note, actorId: req.user.id }));
});

/* ---------- TEAM-VIEW ---------- */

router.get('/team', teamView, async (req, res) => {
  const [users, invites] = await Promise.all([
    query(
      `SELECT id, role, first_name, last_name, username, email, active, must_change_password, can_menu, last_login_at, created_at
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
      canMenu: accounts.MENU_PRIVILEGE_ROLES.includes(u.role) && Boolean(u.can_menu),
      lastLoginAt: u.last_login_at,
      you: u.id === req.user.id,
      canDelete: !accounts.deleteRule(req.user, u),
    })),
    invites: invites.map((i) => ({ id: i.id, email: i.email, role: i.role, sentAt: i.sent_at, expiresAt: i.expires_at, expired: Boolean(i.expired), invitedBy: i.invited_by })),
    emailReady: email.configured(),
    inviteDays: accounts.INVITE_DAYS,
  });
});

/* ---------- TEAM-OWNER ---------- */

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
  const { role, active, firstName, lastName, email: newEmail, canMenu } = req.body || {};
  if (accounts.ownerOnly(req.user, u)) throw new HttpError(403, "Only the owner can change the owner's account.");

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
    await accounts.assertNoOwnerYet(role);
    if (u.role === 'owner') await accounts.assertNotLastOwner(id);
    // The menu & stock privilege is only for admins and developers.
    await query('UPDATE users SET role = ?, can_menu = IF(? IN (\'admin\', \'developer\'), can_menu, 0) WHERE id = ?', [role, role, id]);
    await signOutUser(id); // they sign in again with the new access
    await log(req.user.id, `changed ${u.username} from ${u.role} to ${role}`);
  }
  // Give or take away the menu & stock privilege (admin or developer only).
  if (canMenu !== undefined) {
    if (typeof canMenu !== 'boolean') throw new HttpError(400, 'canMenu must be true or false.');
    const [cur] = await query('SELECT role, can_menu FROM users WHERE id = ?', [id]);
    if (!accounts.MENU_PRIVILEGE_ROLES.includes(cur.role)) throw new HttpError(400, 'Only admins can be given the menu & stock privilege (owners and developers always have it).');
    if (Boolean(cur.can_menu) !== canMenu) {
      await query('UPDATE users SET can_menu = ? WHERE id = ?', [canMenu ? 1 : 0, id]);
      await log(req.user.id, `${canMenu ? 'gave' : 'took away'} the menu & stock privilege ${canMenu ? 'to' : 'from'} ${u.username}`);
    }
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

/* ---------- TEAM-OWNER-DEVELOPER ---------- */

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

/* ---------- SYSTEM-OWNER-DEVELOPER ---------- */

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
