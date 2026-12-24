// Accounts, email invites and password reset links.
//
// Roles, from most to least access:
//   owner     - runs the business: everything, including the team
//   developer - looks after the app: settings, system checks, password
//               reset links, sign everyone out. Can't add, pause or
//               change anyone's role (that's the owner's call).
//   admin     - settings, price, orders, pool corrections, the register
//   cashier   - the register only
const config = require('../config');
const { query, tx } = require('../db');
const { HttpError, hmac, randomToken, hashPassword } = require('../lib/util');
const email = require('./email');

const ROLES = ['owner', 'developer', 'admin', 'cashier'];

const PERMS = {
  register: ['owner', 'developer', 'admin', 'cashier'],
  dashboard: ['owner', 'developer', 'admin'],
  teamView: ['owner', 'developer', 'admin'], // the team tab
  teamSeeAll: ['owner', 'developer'], // the owner's full team screen
  // The developer has the same access as the owner (Dec 2026, for the first
  // event), except changing the owner's own account (see ownerOnly).
  teamManage: ['owner', 'developer'],
  deleteUsers: ['owner', 'developer', 'admin'], // admins: cashiers only
  resetLinks: ['owner', 'developer'],
  signOutAll: ['owner', 'developer'],
  system: ['owner', 'developer'],
};

// Changing drinks, prices and stock: always the owner; an admin or a
// developer only when the owner has given them the menu & stock privilege
// (for a developer that's for testing, and their changes are marked so).
const MENU_PRIVILEGE_ROLES = ['admin'];
const canEditMenu = (u) => Boolean(u) && (u.role === 'owner' || u.role === 'developer' || (MENU_PRIVILEGE_ROLES.includes(u.role) && Boolean(u.canMenu)));

// Profit, break even, stock cost, events and other costs: the same people
// who can change menu & stock (abilities().money).

// Only the owner changes the owner's own account (name, role, pause, delete).
const ownerOnly = (actor, target) => target.role === 'owner' && actor.role !== 'owner';

// What someone may do, sent to the browser so it shows the right buttons.
// Takes a signed-in user (or just a role). The server checks again on
// every call.
const abilities = (user) => {
  const u = typeof user === 'string' ? { role: user } : user || {};
  return { ...Object.fromEntries(Object.entries(PERMS).map(([k, roles]) => [k, roles.includes(u.role)])), menuEdit: canEditMenu(u), money: canEditMenu(u) };
};

// Who may delete whom. Nobody deletes themselves; only an owner deletes
// an owner or developer or admin; admins delete cashiers only.
function deleteRule(actor, target) {
  if (!PERMS.deleteUsers.includes(actor.role)) return 'Only the owner or an admin can delete accounts.';
  if (actor.id === target.id) return "You can't delete your own account.";
  if (ownerOnly(actor, target)) return "Only the owner can delete the owner's account.";
  if (actor.role === 'admin' && target.role !== 'cashier') return 'Admins can delete cashiers only.';
  return null;
}

const INVITE_DAYS = 3;
const RESET_HOURS = 2;

// ---------------------------------------------------------------- checks

function cleanEmail(v) {
  const e = String(v || '').trim().toLowerCase();
  if (e.length > 190 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new HttpError(400, 'Enter a valid email address.');
  return e;
}
function cleanName(v, label) {
  const n = String(v || '').trim().replace(/\s+/g, ' ');
  if (!n || n.length > 40) throw new HttpError(400, `Enter a ${label} (up to 40 characters).`);
  return n;
}
function cleanUsername(v) {
  const u = String(v || '').trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,60}$/.test(u)) throw new HttpError(400, 'Usernames are 3 to 60 letters, numbers, dots, dashes or underscores.');
  return u;
}
function checkPassword(pw) {
  if (typeof pw !== 'string' || pw.length < 10 || pw.length > 200) throw new HttpError(400, 'Use a password of at least 10 characters.');
  return pw;
}
function cleanRole(r) {
  if (!ROLES.includes(r)) throw new HttpError(400, 'Choose a role: owner, developer, admin or cashier.');
  return r;
}

const fullName = (u) => [u.first_name, u.last_name].filter(Boolean).join(' ');
const FULL_NAME_SQL = (alias) => `TRIM(CONCAT(${alias}.first_name, ' ', ${alias}.last_name))`;

async function usernameTaken(username, q = query) {
  const [row] = await q('SELECT id FROM users WHERE username = ?', [username]);
  return Boolean(row);
}
async function emailTaken(address, q = query) {
  const [row] = await q('SELECT id FROM users WHERE email = ?', [address]);
  return Boolean(row);
}

// ---------------------------------------------------------------- users

// There is one owner. The first account (from /setup) is the owner; after
// that nobody can be added, invited or promoted as a second owner.
async function assertNoOwnerYet(role, q = query) {
  if (role !== 'owner') return;
  const [row] = await q(`SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND deleted_at IS NULL`);
  if (row.n > 0) throw new HttpError(409, 'There can only be one owner.');
}

async function createUser({ role, firstName, lastName, email: address, username, password, mustChange }, q = query) {
  await assertNoOwnerYet(cleanRole(role), q);
  const r = await q(
    `INSERT INTO users (role, first_name, last_name, username, email, password_hash, must_change_password)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [cleanRole(role), cleanName(firstName, 'first name'), cleanName(lastName, 'last name'), cleanUsername(username), address ? cleanEmail(address) : null, hashPassword(checkPassword(password)), mustChange ? 1 : 0],
  ).catch((err) => {
    if (err.code === 'ER_DUP_ENTRY') throw new HttpError(409, /email/.test(err.message) ? 'An account already uses that email.' : 'That username is taken.');
    throw err;
  });
  return r.insertId;
}

// The app must always keep at least one active owner.
async function assertNotLastOwner(userId, q = query) {
  const [u] = await q('SELECT role, active FROM users WHERE id = ?', [userId]);
  if (!u || u.role !== 'owner' || !u.active) return;
  const [row] = await q(`SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND active = 1 AND deleted_at IS NULL AND id <> ?`, [userId]);
  if (row.n === 0) throw new HttpError(409, 'This is the only owner. Add another owner first.');
}

// ---------------------------------------------------------------- invites

const linkFor = (path, token) => `${config.publicOrigin}${path}?t=${token}`;

async function sendInviteEmail(invite, token, invitedByName) {
  const link = linkFor('/join', token);
  const what = {
    owner: 'You\'ll have full control of the app, including the team.',
    developer: 'You\'ll look after the app: settings, system checks and password help.',
    admin: 'You\'ll be able to change settings and prices, see orders and correct the pool.',
    cashier: 'You\'ll be able to redeem patty codes and record cash sales on the register.',
  }[invite.role];
  const result = await email.send({
    to: invite.email,
    subject: `You're invited to join Patty Pay as ${invite.role === 'admin' || invite.role === 'owner' ? 'an' : 'a'} ${invite.role}`,
    heading: "You're invited to the team.",
    paragraphs: [
      `${email.esc(invitedByName)} invited you to join <b>Patty Pay</b> as ${/^[aeiou]/.test(invite.role) ? 'an' : 'a'} <b>${invite.role}</b>. ${what}`,
      'Tap the button to choose your name, username and password.',
    ],
    button: 'Set up my account',
    link,
    footer: [
      `This link works once and expires in ${INVITE_DAYS} days. If it expires, ask ${email.esc(invitedByName)} to send a new one.`,
      "Weren't expecting this? You can ignore this email. No account is made until you set one up.",
    ],
  });
  return { ...result, link };
}

async function createInvite({ email: rawEmail, role, invitedBy }) {
  const address = cleanEmail(rawEmail);
  await assertNoOwnerYet(cleanRole(role));
  if (await emailTaken(address)) throw new HttpError(409, 'An account already uses that email.');
  const token = randomToken(32);
  const id = await tx(async (q) => {
    // A new invite to the same email replaces any earlier one.
    await q(`UPDATE invites SET cancelled_at = NOW() WHERE email = ? AND used_at IS NULL AND cancelled_at IS NULL`, [address]);
    const r = await q(
      `INSERT INTO invites (token_hash, email, role, invited_by, expires_at) VALUES (?, ?, ?, ?, NOW() + INTERVAL ? DAY)`,
      [hmac(token, 'invite'), address, role, invitedBy.id, INVITE_DAYS],
    );
    return r.insertId;
  });
  const sent = await sendInviteEmail({ email: address, role }, token, invitedBy.name);
  return { id, ...sent };
}

// Resend = a fresh link and 3 more days; the old link stops working.
async function resendInvite(id, by) {
  const [inv] = await query('SELECT * FROM invites WHERE id = ? AND used_at IS NULL AND cancelled_at IS NULL', [id]);
  if (!inv) throw new HttpError(404, 'That invite was used or cancelled.');
  if (await emailTaken(inv.email)) throw new HttpError(409, 'An account already uses that email.');
  const token = randomToken(32);
  await query(`UPDATE invites SET token_hash = ?, sent_at = NOW(), expires_at = NOW() + INTERVAL ? DAY WHERE id = ?`, [hmac(token, 'invite'), INVITE_DAYS, id]);
  return sendInviteEmail(inv, token, by.name);
}

async function cancelInvite(id) {
  const r = await query('UPDATE invites SET cancelled_at = NOW() WHERE id = ? AND used_at IS NULL AND cancelled_at IS NULL', [id]);
  if (!r.affectedRows) throw new HttpError(404, 'That invite was already used or cancelled.');
}

async function listInvites() {
  return query(
    `SELECT i.id, i.email, i.role, i.sent_at, i.expires_at, (i.expires_at <= NOW()) AS expired, ${FULL_NAME_SQL('u')} AS invited_by
       FROM invites i LEFT JOIN users u ON u.id = i.invited_by
      WHERE i.used_at IS NULL AND i.cancelled_at IS NULL AND i.expires_at > NOW() - INTERVAL 14 DAY
      ORDER BY i.sent_at DESC`,
  );
}

// What the join page shows before the person fills it in.
async function inviteForToken(token) {
  if (!token || String(token).length > 100) return null;
  const [inv] = await query(
    `SELECT i.id, i.email, i.role, i.expires_at, ${FULL_NAME_SQL('u')} AS invited_by
       FROM invites i LEFT JOIN users u ON u.id = i.invited_by
      WHERE i.token_hash = ? AND i.used_at IS NULL AND i.cancelled_at IS NULL AND i.expires_at > NOW()`,
    [hmac(token, 'invite')],
  );
  return inv || null;
}

async function acceptInvite({ token, firstName, lastName, username, password }) {
  return tx(async (q) => {
    const [inv] = await q(
      `SELECT * FROM invites WHERE token_hash = ? AND used_at IS NULL AND cancelled_at IS NULL AND expires_at > NOW() FOR UPDATE`,
      [hmac(String(token || ''), 'invite')],
    );
    if (!inv) throw new HttpError(410, "This invite link doesn't work anymore.", { invalidInvite: true });
    if (await emailTaken(inv.email, q)) throw new HttpError(409, 'An account already uses this email. Try signing in.');
    const userId = await createUser({ role: inv.role, firstName, lastName, email: inv.email, username, password }, q);
    await q('UPDATE invites SET used_at = NOW(), user_id = ? WHERE id = ?', [userId, inv.id]);
    await q("INSERT INTO ledger (type, actor_id, note) VALUES ('account', ?, ?)", [userId, `joined as ${inv.role} from an invite`]);
    return { id: userId, role: inv.role };
  });
}

// ---------------------------------------------------------------- password resets

async function sendResetLink(user) {
  if (!user.email) throw new HttpError(400, "This account has no email yet. They can add one under account, or the owner can set it.");
  const token = randomToken(32);
  // Only the newest link works.
  await query('UPDATE password_resets SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL', [user.id]);
  await query('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, NOW() + INTERVAL ? HOUR)', [hmac(token, 'reset'), user.id, RESET_HOURS]);
  const link = linkFor('/reset', token);
  const result = await email.send({
    to: user.email,
    subject: 'Reset your Patty Pay password',
    heading: 'Choose a new password.',
    paragraphs: [`Hi ${email.esc(user.first_name || '')}, someone asked to reset the password for your Patty Pay account <b>${email.esc(user.username)}</b>.`],
    button: 'Choose a new password',
    link,
    footer: [`This link works once and expires in ${RESET_HOURS} hours.`, "Didn't ask for this? Ignore this email. Your password stays the same."],
  });
  return { ...result, link };
}

async function resetForToken(token) {
  if (!token || String(token).length > 100) return null;
  const [row] = await query(
    `SELECT r.id, u.id AS user_id, u.username, u.first_name FROM password_resets r JOIN users u ON u.id = r.user_id
      WHERE r.token_hash = ? AND r.used_at IS NULL AND r.expires_at > NOW() AND u.active = 1`,
    [hmac(token, 'reset')],
  );
  return row || null;
}

async function useReset({ token, password }) {
  checkPassword(password);
  return tx(async (q) => {
    const [row] = await q(
      `SELECT r.id, r.user_id, u.role FROM password_resets r JOIN users u ON u.id = r.user_id
        WHERE r.token_hash = ? AND r.used_at IS NULL AND r.expires_at > NOW() AND u.active = 1 FOR UPDATE`,
      [hmac(String(token || ''), 'reset')],
    );
    if (!row) throw new HttpError(410, "This reset link doesn't work anymore. Ask for a new one.", { invalidReset: true });
    await q('UPDATE password_resets SET used_at = NOW() WHERE id = ?', [row.id]);
    await q('UPDATE users SET password_hash = ?, must_change_password = 0, failed_logins = 0, locked_until = NULL WHERE id = ?', [hashPassword(password), row.user_id]);
    await q('DELETE FROM sessions WHERE user_id = ?', [row.user_id]);
    await q("INSERT INTO ledger (type, actor_id, note) VALUES ('account', ?, 'reset their password from an email link')", [row.user_id]);
    return { id: row.user_id, role: row.role };
  });
}

// Where each role lands after signing in.
const homeFor = (role) => (role === 'cashier' ? '/register' : '/admin');

module.exports = {
  ROLES,
  PERMS,
  abilities,
  canEditMenu,
  assertNoOwnerYet,
  MENU_PRIVILEGE_ROLES,
  deleteRule,
  ownerOnly,
  INVITE_DAYS,
  RESET_HOURS,
  cleanEmail,
  cleanName,
  cleanUsername,
  checkPassword,
  cleanRole,
  fullName,
  FULL_NAME_SQL,
  usernameTaken,
  emailTaken,
  createUser,
  assertNotLastOwner,
  createInvite,
  resendInvite,
  cancelInvite,
  listInvites,
  inviteForToken,
  acceptInvite,
  sendResetLink,
  resetForToken,
  useReset,
  homeFor,
};
