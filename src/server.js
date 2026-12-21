const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const config = require('./config');
const { query } = require('./db');
const { migrate } = require('./migrations');
const { HttpError, sameOrigin, rateLimit } = require('./lib/util');
const { attachUser } = require('./lib/sessions');
const { webhook } = require('./services/stripe');
const publicRoutes = require('./routes/public');
const { router: authRoutes } = require('./routes/auth');
const registerRoutes = require('./routes/register');
const adminRoutes = require('./routes/admin');
const menuRoutes = require('./routes/menu');
const helpRoutes = require('./routes/help');

const publicDir = path.join(__dirname, '..', 'public');
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy);

app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        fontSrc: ["'self'"],
        connectSrc: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
        objectSrc: ["'none'"],
        ...(config.secureCookies ? { upgradeInsecureRequests: [] } : {}),
      },
    },
    strictTransportSecurity: config.secureCookies ? { maxAge: 31536000, includeSubDomains: false } : false,
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  }),
);

app.get('/healthz', async (req, res) => {
  try {
    await query('SELECT 1');
    res.json({ ok: true });
  } catch {
    res.status(503).json({ ok: false });
  }
});

// Stripe needs the raw bytes to check its signature, so this comes before
// the JSON parser.
app.post('/api/stripe/webhook', express.raw({ type: 'application/json', limit: '256kb' }), (req, res, next) => webhook(req, res).catch(next));

app.use(express.json({ limit: '16kb' }));
app.use('/api', sameOrigin, rateLimit('api', 300, 60));
app.use(attachUser);

// How-to videos (signed-in team only) and their /api/help info.
app.use(helpRoutes);

app.use('/api', publicRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/register', registerRoutes);
app.use('/api/admin/menu', menuRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

// Pages are sent with the app version stamped on their CSS and JS links
// ("app.css?v=1.2.0"), so after an update every browser fetches the new
// files instead of a cached copy.
const pageCache = new Map();
const page = (file) => (req, res) => {
  if (!pageCache.has(file) || !config.isProd) {
    const html = fs.readFileSync(path.join(publicDir, file), 'utf8').replaceAll('?v=dev', `?v=${config.appVersion}`);
    pageCache.set(file, html);
  }
  res.set('Cache-Control', 'no-cache');
  res.type('html').send(pageCache.get(file));
};
app.get('/', page('index.html'));
app.get('/free', page('free.html'));
app.get('/thanks', page('thanks.html'));
app.get('/login', page('login.html'));
app.get('/account', page('account.html'));
app.get('/register', page('register.html'));
app.get('/admin', page('admin.html'));
app.get('/setup', page('setup.html'));
app.get('/join', page('join.html'));
app.get('/reset', page('reset.html'));
app.get('/forgot', page('reset.html'));
app.get('/new-password', page('new-password.html'));
app.get('/privacy', page('privacy.html'));
app.get('/paid', page('paid.html'));

// Scan to pay: the QR on the register points here. While the sale is open
// the phone goes on to Stripe's page; after that, to the paid page, which
// says whether it went through.
const SALE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
app.get('/q/:id', async (req, res) => {
  if (!SALE_ID.test(req.params.id)) return res.status(404).sendFile(path.join(publicDir, '404.html'));
  const [o] = await query(
    `SELECT id, checkout_url, (status = 'pending' AND hold_until > NOW()) AS open FROM orders WHERE id = ? AND channel = 'booth'`,
    [req.params.id],
  );
  if (!o) return res.status(404).sendFile(path.join(publicDir, '404.html'));
  res.set('Cache-Control', 'no-store');
  res.redirect(303, o.open && o.checkout_url ? o.checkout_url : `/paid?o=${o.id}`);
});
app.use(
  express.static(publicDir, {
    index: false,
    maxAge: config.isProd ? '1h' : 0,
    setHeaders: (res, file) => {
      if (file.includes(`${path.sep}fonts${path.sep}`)) res.set('Cache-Control', 'public, max-age=31536000, immutable');
    },
  }),
);
app.use((req, res) => res.status(404).sendFile(path.join(publicDir, '404.html')));

// One error handler: friendly messages for expected errors, nothing
// internal leaks to the browser for unexpected ones.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err?.type === 'entity.parse.failed' || err?.type === 'entity.too.large') return res.status(400).json({ error: 'Bad request.' });
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...(err.extra || {}) });
  console.error('unhandled error', req.method, req.path, err);
  // Kept for the system tab: the newest 200 only.
  query('INSERT INTO error_log (method, path, message) VALUES (?, ?, ?)', [req.method, req.path.slice(0, 255), String(err?.message || err).slice(0, 500)])
    .then(() => query('DELETE FROM error_log WHERE id < (SELECT id FROM (SELECT id FROM error_log ORDER BY id DESC LIMIT 1 OFFSET 199) AS t)'))
    .catch(() => {});
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

migrate()
  .then(() => {
    app.listen(config.port, () => console.log(`patty pay listening on ${config.port} (${config.publicOrigin})`));
  })
  .catch((err) => {
    console.error('database setup failed:', err.message);
    process.exit(1);
  });

process.on('unhandledRejection', (err) => console.error('unhandled rejection', err));

module.exports = app;
