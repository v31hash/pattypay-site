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
| `/login` | the one sign-in page for the whole team; sends each person to their page |
| `/register` | cashier tablet (every role) |
| `/admin` | dashboard for owner, developer and admin (`/admin#team` opens a tab) |
| `/account` | your own name, email and password (how cashiers reach theirs) |
| `/setup` | creates the owner account once, then does nothing |
| `/join` | finish an account from an email invite |
| `/forgot`, `/reset` | ask for and use a password reset link |
| `/new-password` | choose your own password after signing in with a starting one |

## Roles

| Can do | Owner | Developer | Admin | Cashier |
| --- | :---: | :---: | :---: | :---: |
| Redeem codes, record cash sales | ✓ | ✓ | ✓ | ✓ |
| See the pool, orders and activity | ✓ | ✓ | ✓ | ✓ |
| Settings, price, pool corrections | ✓ | ✓ | ✓ | |
| System tab: Stripe, webhook, email, visitor IP, recent errors | ✓ | ✓ | | |
| Team tab: list of everyone | ✓ | ✓ | ✓ | |
| The owner's full team screen (developer: view only, owner buttons locked 🔒) | ✓ | ✓ | | |
| Send password reset links | ✓ | ✓ | | |
| Sign everyone out (lost tablet) | ✓ | ✓ | | |
| Delete accounts | ✓ anyone | | cashiers only | |
| Add people, invites, edit names and emails, change roles, pause or unpause | ✓ | | | |

The app always keeps at least one active owner, and nobody can delete their own
account. The developer role is for whoever looks after the app: support, not
staffing decisions. The owner can pause it.

**Menu.** Every team page has a **menu** (top right) listing only the pages that
person can use: register, the dashboard tabs, my account, the customer pages and
sign out. The server checks every page and action anyway; hiding links is tidiness.

**Deleting** signs the person out everywhere and they can never sign in again. Their
row stays, so past sales and activity keep their name; their email and username are
freed for reuse. It asks to confirm first and can't be undone. **Pause** is the
undoable option.

## Accounts

- Every new account has a **first name, last name, email, username and password**.
  Full names show on the register and in activity.
- Sign in with the **username or the email**.
- **Adding someone** (owner, Team tab), two ways:
  - **Set it up now:** the owner types everything, including a starting password.
    With "ask them to choose a new password" ticked (the default), the person must
    pick their own password the first time they sign in.
  - **Email an invite:** the person gets a link to choose their own name, username
    and password. The link **expires after 3 days** and **works once**. The owner can
    resend (a new link) or cancel it.
- **Forgotten passwords:** "forgot your password?" on `/login` emails a reset
  link (works once, lasts 2 hours). The owner or developer can also send one from Team.
- Without email set up (`SMTP_*` settings), invites and reset links still work: the
  dashboard shows the link to copy and send by text or WhatsApp.

## Security, in short

- Card details go straight to Stripe; the server sets every price and checks
  Stripe's signature and amount before anything is added to the pool.
- Passwords are hashed with scrypt. Five wrong passwords pause an account for
  15 minutes. Sessions live in the database and end when an account is paused.
- Pages run with a strict Content Security Policy (no inline scripts), and
  every change must come from the site's own pages.
- Invite and reset links are long random tokens, stored only as a keyed hash, used
  once, and short-lived. Opening one removes it from the address bar.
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

You need Node.js 20+ and MySQL or MariaDB.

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
