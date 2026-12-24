# Deploying to cPanel

The examples use the domain `pattypay.example.com` and the cPanel user `rhmuser`.
Swap in the real ones.

## 1. Create the database

cPanel → **MySQL Databases**:

1. Create a database: `pattypay` → cPanel names it `rhmuser_pattypay`.
2. Create a user: `pattypay` with a long random password → `rhmuser_pattypay`.
3. Add the user to the database with **ALL PRIVILEGES**.

The app creates its own tables the first time it starts.

## 2. Create the Node.js app

cPanel → **Setup Node.js App** → **Create Application**:

| Field | Value |
| --- | --- |
| Node.js version | 24 or 22 (20 at the oldest) |
| Application mode | Production |
| Application root | `pattypay` (a folder in your home directory, **not** inside `public_html`) |
| Application URL | `pattypay.example.com` |
| Application startup file | `app.js` |

Under **Environment variables**, add these (see `.env.example` for what each one is):

| Name | Example value |
| --- | --- |
| `NODE_ENV` | `production` |
| `PUBLIC_ORIGIN` | `https://pattypay.example.com` |
| `SESSION_SECRET` | 64 hex characters from `openssl rand -hex 32` |
| `DB_HOST` | `localhost` |
| `DB_NAME` | `rhmuser_pattypay` |
| `DB_USER` | `rhmuser_pattypay` |
| `DB_PASSWORD` | the password from step 1 |
| `CURRENCY` | `cad` |
| `TIMEZONE` | `America/Toronto` |
| `SETUP_TOKEN` | 16+ random characters, used once in step 5 |

Click **Create**. cPanel makes the app folder and a `.htaccess` in the domain's folder
that points traffic at the app. Don't edit that `.htaccess` by hand.

## 3. Upload the code

### First time

The GitHub Action uploads everything except `node_modules`, docs, tests and `.env`
files.

1. Move `deploy/github-deploy.yml` to `.github/workflows/deploy.yml` (create the
   folders) and commit it.
2. In GitHub → **Settings → Secrets and variables → Actions**, add `FTP_SERVER`,
   `FTP_USERNAME`, `FTP_PASSWORD` and `FTP_SERVER_DIR`.
   Best practice: in cPanel → **FTP Accounts**, make an account whose home is the
   app folder (`/home/rhmuser/pattypay`). Then `FTP_SERVER_DIR` is `/`.
3. Push to `main` (or run the workflow by hand from the **Actions** tab).

### Install packages

FTP only copies files. In cPanel → **Setup Node.js App** → your app:

1. Click **Run NPM Install**.
2. Click **Restart**.

Do this again only when `package.json` changes. Ordinary code changes just need a
push: the Action uploads them and restarts the app through `tmp/restart.txt`.

## 4. Force HTTPS

cPanel → **Domains** → turn on **Force HTTPS Redirect** for the domain.
AutoSSL issues the certificate.

## 5. Create the owner account

1. Open `https://pattypay.example.com/setup`.
2. Enter the `SETUP_TOKEN` value, the owner's first and last name, email, a username and a password.
3. Remove `SETUP_TOKEN` from the environment variables and restart.

No browser access to set up? In cPanel → **Terminal**, copy the "Enter to the
virtual environment" command from the Node.js App page, then run:

```bash
node scripts/create-user.js --role owner --username sam --first Sam --last Lee --email sam@example.com
```

The owner then adds everyone else under **Dashboard → Team**.

## 6. Check what the server sees

Sign in at `/admin`. The **Today** tab shows **setup** notes:

- If it says the server sees you as `127.0.0.1`, visitors' real addresses aren't
  reaching the app. The app then switches off IP rate limits (logins still lock
  after 5 wrong passwords). Try `TRUST_PROXY=true` and restart. If the domain is
  behind Cloudflare's proxy, the address you see should be your own public IP.
- When it shows your public IP, you're set.

## 7. Set up email (invites, password resets, receipts, free codes)

1. cPanel → **Email Accounts** → **Create**: `no-reply@pattypay.ca` with a generated
   password. Save the password.
2. Click **Connect Devices** next to it and note the **outgoing server** and its
   **SMTP port** (usually 465).
3. In **Setup Node.js App**, add:

| Name | Example value |
| --- | --- |
| `SMTP_HOST` | the outgoing server, e.g. `mail.pattypay.ca` |
| `SMTP_PORT` | `465` |
| `SMTP_USER` | `no-reply@pattypay.ca` |
| `SMTP_PASSWORD` | that mailbox's password |
| `MAIL_FROM` | `no-reply@pattypay.ca` |

4. Restart, then **Dashboard → System → send me a test email**.

Until this is done, invites and reset links still work: the dashboard shows the link
to copy and send yourself. Cash receipts and the register's **free patty for someone**
(email and redeem) are hidden until email works. (When testing on your own computer, those emails are
printed in the terminal instead of sent.)

## 8. Connect Stripe

1. Stripe → **Developers → API keys** → create a **restricted key** with
   **Checkout Sessions: Write**, **PaymentIntents: Read**, **Charges: Read** (these
   two let the app save Stripe's receipt number) and **Balance transactions: Read**
   (the real card fee on each sale, for break even on the today tab). Add it as
   `STRIPE_SECRET_KEY`. A standard secret key already has all of these.
   The same key runs **scan to pay** on the register (Write also lets the register close
   a QR's payment page when it's cancelled or runs out).
2. Stripe → **Developers → Webhooks** → **Add endpoint**:
   - URL: `https://pattypay.example.com/api/stripe/webhook`
   - Events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
     `checkout.session.async_payment_failed`, `checkout.session.expired`,
     `charge.refunded`, `charge.dispute.created`, `charge.updated`,
     `payment_intent.succeeded` (tap to pay)
   - Copy the signing secret (`whsec_…`) into `STRIPE_WEBHOOK_SECRET`.
3. Restart the app. In **Dashboard → Settings**, turn on **online orders**. The register's
   **scan QR** and **tap to pay** options show as soon as the key is in, whether online
   orders are on or not.
4. Stripe → **Settings → Customer emails** → turn on **Successful payments**, so buyers
   get Stripe's receipt by email (live mode only: Stripe doesn't email test receipts).

Start with test keys (`rk_test_…`) and pay with card `4242 4242 4242 4242`. Swap to
live keys and a live webhook when the client is ready.

## Day to day

| Task | Where |
| --- | --- |
| Open or close the booth for free claims | Dashboard → Settings |
| Change the price | Dashboard → Settings |
| Refund someone | Stripe dashboard. The pool adjusts by itself. |
| Fix a miscount | Dashboard → Pool |
| Add someone (set up now or email invite), change a role, pause an account | Dashboard → Team (owner) |
| Someone forgot their password | They use "forgot your password?", or owner/developer → Team → send reset link |
| Check Stripe, email and errors | Dashboard → System (owner/developer) |
| Lost the register tablet | Dashboard → Team → Sign everyone out |
| See errors | cPanel → Setup Node.js App → your app → set a **Passenger log file** and read it in File Manager |

## Backups

The database is everything. Make sure cPanel/JetBackup backups include it, and
download a copy now and then from **phpMyAdmin → Export**.
