// Creates an account, or resets its password if the username exists.
// Use it from cPanel's Terminal (after the "source .../activate" command
// from the Node.js App page) if you can't use the /setup page:
//
//   node scripts/create-user.js --role owner --username sam --first Sam --last Lee --email sam@example.com
//
// Roles: owner, developer, admin, cashier. It asks for the password, or
// reads it from PATTYPAY_PASSWORD.
const readline = require('node:readline');
const { migrate } = require('../src/migrations');
const { pool, query } = require('../src/db');
const { hashPassword } = require('../src/lib/util');
const accounts = require('../src/services/accounts');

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
  const role = accounts.cleanRole(args.role);
  const username = accounts.cleanUsername(args.username);
  await migrate(() => {});
  const password = accounts.checkPassword(await ask('Password (10+ characters): '));
  const [existing] = await query('SELECT id FROM users WHERE username = ?', [username]);
  if (existing) {
    await query(
      'UPDATE users SET password_hash = ?, role = ?, active = 1, must_change_password = 0, failed_logins = 0, locked_until = NULL WHERE id = ?',
      [hashPassword(password), role, existing.id],
    );
    await query('DELETE FROM sessions WHERE user_id = ?', [existing.id]);
    console.log(`Updated ${username} (${role}). Their old sign-ins were ended.`);
  } else {
    if (!args.email) throw new Error('--email is required for a new account');
    await accounts.createUser({ role, firstName: args.first, lastName: args.last, email: args.email, username, password });
    console.log(`Created ${role} account ${username}.`);
  }
})()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
