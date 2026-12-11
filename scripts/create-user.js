// Creates an account, or resets its password if the username exists.
// Use it from cPanel's Terminal (after "source .../activate" from the
// Node.js App page) if you can't use the /setup page:
//
//   node scripts/create-user.js --role owner --username sam --name "Sam"
//
// It asks for the password. You can also pass it in PATTYPAY_PASSWORD.
const readline = require('node:readline');
const { migrate } = require('../src/migrations');
const { pool, query } = require('../src/db');
const { hashPassword } = require('../src/lib/util');

const args = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, '')] = argv[i + 1];

function ask(prompt) {
  if (process.env.PATTYPAY_PASSWORD) return Promise.resolve(process.env.PATTYPAY_PASSWORD);
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => rl.output.write(s.includes(prompt) ? prompt : '');
    rl.question(prompt, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

(async () => {
  const role = args.role;
  const username = String(args.username || '').trim().toLowerCase();
  const name = args.name || username;
  if (!['owner', 'admin', 'cashier'].includes(role)) throw new Error('--role must be owner, admin or cashier');
  if (!/^[a-z0-9._-]{3,60}$/.test(username)) throw new Error('--username: 3 to 60 letters, numbers, dots, dashes or underscores');
  await migrate(() => {});
  const password = await ask('Password (10+ characters): ');
  if (password.length < 10) throw new Error('Password must be at least 10 characters.');
  const [existing] = await query('SELECT id FROM users WHERE username = ?', [username]);
  if (existing) {
    await query('UPDATE users SET password_hash = ?, role = ?, active = 1, failed_logins = 0, locked_until = NULL WHERE id = ?', [hashPassword(password), role, existing.id]);
    await query('DELETE FROM sessions WHERE user_id = ?', [existing.id]);
    console.log(`Updated ${username} (${role}). Their old sign-ins were ended.`);
  } else {
    await query('INSERT INTO users (role, name, username, password_hash) VALUES (?, ?, ?, ?)', [role, name, username, hashPassword(password)]);
    console.log(`Created ${role} account ${username}.`);
  }
})()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
