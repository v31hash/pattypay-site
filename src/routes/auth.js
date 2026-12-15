// Signing in and everything about your own account: sign in with a
// username or email, change your password, update your name and email,
// accept an invite, reset a forgotten password, and first-time setup.
const crypto = require('node:crypto');
const express = require('express');
const config = require('../config');
const { query, tx } = require('../db');
const { HttpError, rateLimit, hashPassword, verifyPassword, DUMMY_HASH } = require('../lib/util');
const { createSession, destroySession } = require('../lib/sessions');
const accounts = require('../services/accounts');

const router = express.Router();
const LOCK_AFTER = 5;
const LOCK_MINUTES = 15;
const loginLimit = rateLimit('login', 10, 15 * 60);
const linkLimit = rateLimit('links', 20, 15 * 60);

const me = (u) => u && {
  firstName: u.firstName,
  lastName: u.lastName,
  name: u.name,
  role: u.role,
  username: u.username,
  email: u.email,
  mustChangePassword: u.mustChangePassword,
  home: accounts.homeFor(u.role),
  can: accounts.abilities(u.role),
};

// ---------------------------------------------------------------- sign in / out

router.post('/login', loginLimit, async (req, res) => {
  const login = String(req.body?.username || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!login || !password || login.length > 190 || password.length > 200) throw new HttpError(400, 'Enter your username or email, and your password.');

  // Usernames can't contain "@", so an "@" means an email address.
  const [user] = await query(
    `SELECT id, role, password_hash, active, failed_logins, must_change_password, (locked_until > NOW()) AS locked
       FROM users WHERE ${login.includes('@') ? 'email' : 'username'} = ?`,
    [login],
  );
  const ok = verifyPassword(password, user?.password_hash || DUMMY_HASH);
  if (!user || !user.active || user.locked || !ok) {
    if (user && !user.locked) {
      const fails = user.failed_logins + 1;
      await query(
        `UPDATE users SET failed_logins = ?, locked_until = IF(? >= ?, NOW() + INTERVAL ? MINUTE, locked_until) WHERE id = ?`,
        [fails, fails, LOCK_AFTER, LOCK_MINUTES, user.id],
      );
    }
    // One message for every failure, so it doesn't reveal which accounts exist.
    throw new HttpError(401, 'Wrong username, email or password, or the account is paused for a few minutes after too many tries.');
  }
  await query('UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = NOW() WHERE id = ?', [user.id]);
  await destroySession(req, res);
  await createSession(res, user);
  await query("INSERT INTO ledger (type, actor_id, note) VALUES ('signin', ?, ?)", [user.id, user.role]);
  res.json({ ok: true, mustChangePassword: Boolean(user.must_change_password), home: accounts.homeFor(user.role) });
});

router.get('/me', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ user: me(req.user) || null });
});

router.post('/logout', async (req, res) => {
  await destroySession(req, res);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- your own account

// Change your password. Also clears "choose a new password first".
// Signs you out everywhere else.
router.post('/password', loginLimit, async (req, res) => {
  if (!req.user) throw new HttpError(401, 'Please sign in.');
  const [u] = await query('SELECT password_hash FROM users WHERE id = ?', [req.user.id]);
  if (!verifyPassword(String(req.body?.current || ''), u.password_hash)) throw new HttpError(400, 'Your current password is wrong.');
  accounts.checkPassword(req.body?.next);
  if (req.body.next === req.body.current) throw new HttpError(400, 'Choose a password different from the current one.');
  await query('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?', [hashPassword(req.body.next), req.user.id]);
  await query('DELETE FROM sessions WHERE user_id = ? AND id <> ?', [req.user.id, req.user.sid]);
  res.json({ ok: true, home: accounts.homeFor(req.user.role) });
});

// Update your own first name, last name and email.
router.patch('/profile', async (req, res) => {
  if (!req.user) throw new HttpError(401, 'Please sign in.');
  const firstName = accounts.cleanName(req.body?.firstName, 'first name');
  const lastName = accounts.cleanName(req.body?.lastName, 'last name');
  const address = accounts.cleanEmail(req.body?.email);
  await query('UPDATE users SET first_name = ?, last_name = ?, email = ? WHERE id = ?', [firstName, lastName, address, req.user.id]).catch((err) => {
    if (err.code === 'ER_DUP_ENTRY') throw new HttpError(409, 'Another account already uses that email.');
    throw err;
  });
  res.json({ ok: true });
});

router.get('/username-available', rateLimit('uname', 60, 60), async (req, res) => {
  let u;
  try {
    u = accounts.cleanUsername(req.query.u);
  } catch {
    return res.json({ available: false, valid: false });
  }
  res.json({ available: !(await accounts.usernameTaken(u)), valid: true });
});

// ---------------------------------------------------------------- invites

router.get('/invite', linkLimit, async (req, res) => {
  const inv = await accounts.inviteForToken(req.query.t);
  res.set('Cache-Control', 'no-store');
  if (!inv) return res.json({ valid: false });
  res.json({ valid: true, email: inv.email, role: inv.role, invitedBy: inv.invited_by, expiresAt: inv.expires_at });
});

router.post('/invite', linkLimit, async (req, res) => {
  const b = req.body || {};
  const user = await accounts.acceptInvite({ token: b.token, firstName: b.firstName, lastName: b.lastName, username: b.username, password: b.password });
  await createSession(res, user);
  res.json({ ok: true, home: accounts.homeFor(user.role) });
});

// ---------------------------------------------------------------- forgotten password

// Always answers the same way, so it doesn't reveal which emails have accounts.
router.post('/forgot', rateLimit('forgot', 5, 15 * 60), async (req, res) => {
  let address;
  try {
    address = accounts.cleanEmail(req.body?.email);
  } catch {
    throw new HttpError(400, 'Enter a valid email address.');
  }
  const [user] = await query('SELECT id, email, username, first_name FROM users WHERE email = ? AND active = 1', [address]);
  if (user) await accounts.sendResetLink(user);
  res.json({ ok: true });
});

router.get('/reset', linkLimit, async (req, res) => {
  const r = await accounts.resetForToken(req.query.t);
  res.set('Cache-Control', 'no-store');
  res.json(r ? { valid: true, username: r.username, firstName: r.first_name } : { valid: false });
});

router.post('/reset', linkLimit, async (req, res) => {
  const user = await accounts.useReset({ token: req.body?.token, password: req.body?.password });
  await createSession(res, user);
  res.json({ ok: true, home: accounts.homeFor(user.role) });
});

// ---------------------------------------------------------------- first-time setup
// Creates the first owner from the browser, so the site can be set up
// without a terminal. Needs SETUP_TOKEN and only works while there are no
// accounts at all.

const tokenOk = (t) => {
  if (!config.setupToken || config.setupToken.length < 16) return false;
  const a = crypto.createHash('sha256').update(String(t || '')).digest();
  const b = crypto.createHash('sha256').update(config.setupToken).digest();
  return crypto.timingSafeEqual(a, b);
};

router.get('/setup', async (req, res) => {
  const [row] = await query('SELECT COUNT(*) AS n FROM users');
  res.json({ needed: row.n === 0, tokenConfigured: config.setupToken.length >= 16 });
});

router.post('/setup', loginLimit, async (req, res) => {
  if (!tokenOk(req.body?.token)) throw new HttpError(403, 'The setup code is wrong, or SETUP_TOKEN is not set (16+ characters).');
  const b = req.body;
  const user = await tx(async (q) => {
    await q("SELECT GET_LOCK('pattypay_setup', 10)");
    try {
      const [row] = await q('SELECT COUNT(*) AS n FROM users');
      if (row.n > 0) throw new HttpError(409, 'Setup is already done. Sign in instead.');
      if (!b.email) throw new HttpError(400, 'Enter your email address.');
      const id = await accounts.createUser({ role: 'owner', firstName: b.firstName, lastName: b.lastName, email: b.email, username: b.username, password: b.password }, q);
      return { id, role: 'owner' };
    } finally {
      await q("SELECT RELEASE_LOCK('pattypay_setup')");
    }
  });
  await createSession(res, user);
  res.json({ ok: true });
});

module.exports = { router };
