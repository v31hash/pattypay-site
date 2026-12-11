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
| Node.js version | 22 if offered, otherwise 20 or 18 |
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
2. Enter the `SETUP_TOKEN` value, the owner's name, a username and a password.
3. Remove `SETUP_TOKEN` from the environment variables and restart.

No browser access to set up? In cPanel → **Terminal**, copy the "Enter to the
virtual environment" command from the Node.js App page, then run:

```bash
node scripts/create-user.js --role owner --username sam --name "Sam"
```

The owner then adds the Admin and Cashier accounts under **Dashboard → Team**.

## 6. Check what the server sees

Sign in at `/admin`. The **Today** tab shows **setup** notes:

- If it says the server sees you as `127.0.0.1`, visitors' real addresses aren't
  reaching the app. The app then switches off IP rate limits (logins still lock
  after 5 wrong passwords). Try `TRUST_PROXY=true` and restart. If the domain is
  behind Cloudflare's proxy, the address you see should be your own public IP.
- When it shows your public IP, you're set.

## 7. Connect Stripe

1. Stripe → **Developers → API keys** → create a **restricted key** with
   **Checkout Sessions: Write**. Add it as `STRIPE_SECRET_KEY`.
2. Stripe → **Developers → Webhooks** → **Add endpoint**:
   - URL: `https://pattypay.example.com/api/stripe/webhook`
   - Events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
     `checkout.session.async_payment_failed`, `checkout.session.expired`,
     `charge.refunded`, `charge.dispute.created`
   - Copy the signing secret (`whsec_…`) into `STRIPE_WEBHOOK_SECRET`.
3. Restart the app. In **Dashboard → Settings**, turn on **online orders**.

Start with test keys (`rk_test_…`) and pay with card `4242 4242 4242 4242`. Swap to
live keys and a live webhook when the client is ready.

## Day to day

| Task | Where |
| --- | --- |
| Open or close the booth for free claims | Dashboard → Settings |
| Change the price | Dashboard → Settings |
| Refund someone | Stripe dashboard. The pool adjusts by itself. |
| Fix a miscount | Dashboard → Pool |
| New cashier, reset a password, pause an account | Dashboard → Team (owner) |
| Lost the register tablet | Dashboard → Team → Sign everyone out |
| See errors | cPanel → Setup Node.js App → your app → set a **Passenger log file** and read it in File Manager |

## Backups

The database is everything. Make sure cPanel/JetBackup backups include it, and
download a copy now and then from **phpMyAdmin → Export**.
