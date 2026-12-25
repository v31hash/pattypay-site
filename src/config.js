// All settings that differ between servers come from environment variables.
// On cPanel, add them under Setup Node.js App -> Environment variables.
// Locally, put them in a .env file next to app.js (never upload that file).
const fs = require('node:fs');
const path = require('node:path');

const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    // Spaces at either end don't count (an invisible space after a token
    // would otherwise stop it matching).
    const value = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

const env = process.env;
const problems = [];
const need = (name) => {
  if (!env[name]) problems.push(`${name} is not set`);
  return env[name] || '';
};

const nodeEnv = env.NODE_ENV || 'production';
const isProd = nodeEnv === 'production';
const publicOrigin = need('PUBLIC_ORIGIN').replace(/\/+$/, '');
const sessionSecret = need('SESSION_SECRET');
if (sessionSecret && !/^[0-9a-f]{64}$/i.test(sessionSecret)) problems.push('SESSION_SECRET must be 64 hex characters (openssl rand -hex 32)');
if (isProd && publicOrigin && !publicOrigin.startsWith('https://')) problems.push('PUBLIC_ORIGIN must start with https:// in production');

const allowDemoPayments = env.ALLOW_DEMO_PAYMENTS === 'true';
if (isProd && allowDemoPayments) problems.push('ALLOW_DEMO_PAYMENTS=true is not allowed when NODE_ENV=production');

// Express "trust proxy": on cPanel the app sits behind Apache/LiteSpeed on
// the same machine, so "loopback" makes req.ip the visitor's address.
function trustProxy(v) {
  if (v === undefined || v === '') return 'loopback';
  if (v === 'false') return false;
  if (v === 'true') return true;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

if (problems.length) {
  console.error('Patty Pay cannot start. Fix these environment variables:');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

module.exports = {
  env: nodeEnv,
  isProd,
  port: Number(env.PORT) || 3000,
  publicOrigin,
  secureCookies: publicOrigin.startsWith('https://'),
  sessionSecret: Buffer.from(sessionSecret, 'hex'),
  db: {
    host: env.DB_HOST || 'localhost',
    port: Number(env.DB_PORT) || 3306,
    database: need('DB_NAME'),
    user: need('DB_USER'),
    password: env.DB_PASSWORD || '',
    socketPath: env.DB_SOCKET || undefined,
  },
  stripeSecretKey: env.STRIPE_SECRET_KEY || '',
  stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
  currency: (env.CURRENCY || 'cad').toLowerCase(),
  timezone: env.TIMEZONE || 'America/Toronto',
  trustProxy: trustProxy(env.TRUST_PROXY),
  setupToken: env.SETUP_TOKEN || '',
  // Outgoing email (invites, password resets). Use a mailbox made in
  // cPanel -> Email Accounts. Without SMTP_HOST, nothing is emailed and
  // the dashboard shows the link to copy and send yourself.
  smtp: {
    host: env.SMTP_HOST || '',
    port: Number(env.SMTP_PORT) || 465,
    user: env.SMTP_USER || '',
    password: env.SMTP_PASSWORD || '',
  },
  mailFrom: env.MAIL_FROM || env.SMTP_USER || '',
  appVersion: require('../package.json').version,
  allowDemoPayments,
};
