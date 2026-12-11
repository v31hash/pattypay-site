// Sign-in for all three roles (owner, admin, cashier) with a username and
// password, plus first-time setup of the owner account.
const express = require('express');
const config = require('../config');
const { query, tx } = require('../db');
const { HttpError, rateLimit, hashPassword, verifyPassword, DUMMY_HASH, randomToken } = require('../lib/util');
const { createSession, destroySession, signOutUser } = require('../lib/sessions');
const crypto = require('node:crypto');

const router = express.Router();
const LOCK_AFTER = 5;
const LOCK_MINUTES = 15;
const loginLimit = rateLimit('login', 10, 15 * 60);

function checkNewPassword(pw) {
  if (typeof pw !== 'string' || pw.length < 10 || pw.length > 200) throw new HttpError(400, 'Use a password of at least 10 characters.');
}
const cleanUsername = (u) => String(u || '').trim().toLowerCase();

router.post('/login', loginLimit, async (req, res) => {
  const username = cleanUsername(req.body?.username);
  const password = String(req.body?.password || '');
  if (!username || !password || username.length > 60 || password.length > 200) throw new HttpError(400, 'Enter your username and password.');

  const [user] = await query(
    'SELECT id, role, name, password_hash, active, failed_logins, (locked_until > NOW()) AS locked FROM users WHERE username = ?',
    [username],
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
    // Same message whatever went wrong, so it doesn't reveal which
    // usernames exist.
    throw new HttpError(401, 'Wrong username or password, or the account is paused for a few minutes after too many tries.');
  }
  await query('UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = NOW() WHERE id = ?', [user.id]);
  await destroySession(req, res);
  await createSession(res, user);
  await query("INSERT INTO ledger (type, actor_id, note) VALUES ('signin', ?, ?)", [user.id, user.role]);
  res.json({ user: { name: user.name, role: user.role } });
});

router.get('/me', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ user: req.user ? { name: req.user.name, role: req.user.role, username: req.user.username } : null });
});

router.post('/logout', async (req, res) => {
  await destroySession(req, res);
  res.json({ ok: true });
});

// Change your own password. Signs you out everywhere else.
router.post('/password', loginLimit, async (req, res) => {
  if (!req.user) throw new HttpError(401, 'Please sign in.');
  const [u] = await query('SELECT password_hash FROM users WHERE id = ?', [req.user.id]);
  if (!verifyPassword(String(req.body?.current || ''), u.password_hash)) throw new HttpError(400, 'Your current password is wrong.');
  checkNewPassword(req.body?.next);
  await query('UPDATE users SET password_hash = ? WHERE id = ?', [hashPassword(req.body.next), req.user.id]);
  await query('DELETE FROM sessions WHERE user_id = ? AND id <> ?', [req.user.id, req.user.sid]);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- first-time setup
// Creates the owner account from the browser, so the site can be set up
// without a terminal. Needs SETUP_TOKEN (an environment variable) and only
// works while there are no accounts at all.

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
  const name = String(req.body?.name || '').trim();
  const username = cleanUsername(req.body?.username);
  if (!name || name.length > 60) throw new HttpError(400, 'Enter your name.');
  if (!/^[a-z0-9._-]{3,60}$/.test(username)) throw new HttpError(400, 'Usernames are 3 to 60 letters, numbers, dots, dashes or underscores.');
  checkNewPassword(req.body?.password);
  const hash = hashPassword(req.body.password);
  const user = await tx(async (q) => {
    // Locks the table check so two setups can't both succeed.
    await q("SELECT GET_LOCK('pattypay_setup', 10)");
    try {
      const [row] = await q('SELECT COUNT(*) AS n FROM users');
      if (row.n > 0) throw new HttpError(409, 'Setup is already done. Sign in instead.');
      const r = await q(`INSERT INTO users (role, name, username, password_hash) VALUES ('owner', ?, ?, ?)`, [name, username, hash]);
      return { id: r.insertId, role: 'owner', name };
    } finally {
      await q("SELECT RELEASE_LOCK('pattypay_setup')");
    }
  });
  await createSession(res, user);
  res.json({ ok: true });
});

module.exports = { router, checkNewPassword, cleanUsername, signOutUser, randomToken };
