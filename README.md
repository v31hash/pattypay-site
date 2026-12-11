# Patty Pay (slim)

A pay-it-forward patty booth for cPanel hosting. People buy patties for themselves,
gift patties to a shared pool, or claim a free one from the pool. The cashier
redeems codes on a tablet.

This is the slim rebuild of `pattypay-handoff`. It runs as a normal Node.js app in
cPanel with a MySQL database: no Docker, no Redis, no websockets.

## How it works (patty = $5)

| Who | Does | Pool |
| --- | --- | --- |
| Sarah, online | Picks 1 for her + 2 for the pool, pays $15 on Stripe. Gets pickup code `M4TXQ2`. | +2 |
| Cashier | Types `M4TXQ2`, hands Sarah her patty. | no change |
| Ahmed, in person | Pays $10 cash: 1 for him, 1 for the pool. Cashier taps **record cash sale**. | +1 |
| Mike, needs one | Opens `/free`, taps the button, gets code `K7QP` (good for 15 minutes). | 1 held |
| Cashier | Types `K7QP`, gives Mike a patty. | −1 |

If Mike never comes, his code expires and the held patty goes back to the pool.

- **4-character codes** are free patties. **6-character codes** are online pickups.
- Refunds and disputes are handled in the Stripe dashboard. The app takes the
  gifted patties back out of the pool by itself.

## Pages

| Address | Who |
| --- | --- |
| `/` | customers: buy for yourself and/or gift to the pool |
| `/free` | anyone who needs a patty |
| `/register` | cashier tablet (any account can sign in) |
| `/admin` | owner and admin dashboard |
| `/setup` | creates the owner account once, then does nothing |

## Roles

| Can do | Owner | Admin | Cashier |
| --- | :---: | :---: | :---: |
| Redeem codes, record cash sales | ✓ | ✓ | ✓ |
| See the pool and today's activity | ✓ | ✓ | ✓ |
| Correct the pool, see orders | ✓ | ✓ | |
| Change price and settings | ✓ | ✓ | |
| Add, pause and reset Admin and Cashier accounts | ✓ | | |
| Sign everyone out | ✓ | | |

Stripe keys are environment variables in cPanel, so no account can see or change them.

## Security, in short

- Card details go straight to Stripe; the server sets every price and checks
  Stripe's signature and amount before anything is added to the pool.
- Passwords are hashed with scrypt. Five wrong passwords pause an account for
  15 minutes. Sessions live in the database and end when an account is paused.
- Pages run with a strict Content Security Policy (no inline scripts), and
  every change must come from the site's own pages.
- Not included: two-step (2FA) sign-in. Use long passwords, especially for the
  owner, or ask for 2FA to be added.

## Project layout

```
app.js                 startup file for cPanel
src/server.js          web server, security headers, pages
src/migrations.js      database tables (created automatically on start)
src/services/pool.js   the pool, orders, codes: all the money logic
src/services/stripe.js Stripe Checkout and webhook
src/routes/            public, auth, register and admin API
public/                pages, styles, scripts, fonts
scripts/               migrate and create-user commands
test/smoke.js          end-to-end check against a running copy
deploy/github-deploy.yml  GitHub Action: move to .github/workflows/deploy.yml
```

## Run it on your computer

You need Node.js 18+ and MySQL or MariaDB.

```bash
npm install
cp .env.example .env      # fill in DB_*, SESSION_SECRET (openssl rand -hex 32),
                          # PUBLIC_ORIGIN=http://localhost:3000, NODE_ENV=development,
                          # ALLOW_DEMO_PAYMENTS=true, SETUP_TOKEN=any-16-characters
npm start
open http://localhost:3000/setup
```

To run the checks, start on an empty database, then:

```bash
SETUP_TOKEN=<same as .env> npm test
```

## Put it on cPanel

See **[docs/DEPLOY-CPANEL.md](docs/DEPLOY-CPANEL.md)**.
