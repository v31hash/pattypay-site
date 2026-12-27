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
| Ahmed, in person | Hands over $20 for 1 for him, 1 for the pool. Cashier types $20 in **cash received** (optional), the register shows **give back $10.00**, cashier taps **record cash sale**. The receipt shows the cash and the change. | +1 |
| Sam, in person, tap | Cashier rings up 1 for him and picks **tap to pay**: the register shows `R-1046`. The cashier enters $5.00 in the Stripe Terminal app with the note `R-1046`; Sam taps his card. The register flips to paid when Stripe reports it. | no change |
| Lina, in person, by card | Cashier rings up 1 for her + 1 for the pool, picks **scan QR**, taps **show QR code**. Lina scans it and pays on her own phone. The register flips to paid; her phone shows "show this to the cashier" with the receipt number. | +1 |
| Mike, needs one | Opens `/free`, types his email, taps the button, gets code `K7QP` (good for 15 minutes). | 1 held |
| Cashier | Types `K7QP`, gives Mike a patty. | −1 |

If Mike never comes, his code expires and the held patty goes back to the pool.

**Receipts.** Every sale gets a receipt number (`R-1001`, `R-1002`…), shown on the
dashboard's **receipts** tab. Cash customers can give an email for a receipt (optional).
Online buyers get Stripe's receipt; Stripe's receipt number and link are saved on ours,
so the receipts tab finds a sale by either number, or by its pickup code.

**Free patty limits.** One free patty per email and one per phone a day (the phone is
known by a cookie, so a second email on the same phone is refused). No team member's
email can get one, and a browser signed in to a team account can't claim on `/free`.
At the register, **email and redeem patty code** gives a free patty to someone at the
counter: the code is emailed to them as their record and redeemed at once (it never sits
in open free codes). The email limit still applies. If the patty doesn't go out, the
person who gave it can **put it back in the pool** within 10 minutes.

**Scan to pay.** Card sales at the booth need no card reader: the register shows a QR,
the customer pays on Stripe's page on their own phone (card, Apple Pay, Google Pay), and
the sale counts only once Stripe confirms it. The QR works for 5 minutes, and the
cashier can cancel it any time; either way Stripe's page is closed so it can't be paid
later. While the QR is up, its patties and drinks are kept aside so another sale can't
take the last one. It uses the same Stripe key and webhook as online orders, and shows
only when card payments are set up.

**Tap to pay.** The cashier takes the card on their own phone in Stripe's **Stripe Terminal**
app (Tap to Pay: cards, Apple Pay, Google Pay, Interac). The register starts the sale and
gives it its receipt number straight away, for the cashier to type in the app's note. When
Stripe reports the payment (the `payment_intent.succeeded` webhook, and the register also
asks Stripe every few seconds), it's matched to the sale: first by the receipt number in
the note with the same amount, then, with no note or a typo, by being the only waiting tap
sale with exactly that amount from the 15 minutes before. A different amount never
matches by itself. Anything that doesn't match goes to **tap payments to check** on the
receipts tab, where the owner or an admin links it to its sale or sets it aside. The note
can be `R-1160`, `R1160` or just `1160`. When the amount is different (the cashier typed
the wrong amount in the Stripe app), **confirm anyway** puts the payment on its sale after
a check: the sale's total becomes what Stripe took, and the receipt shows the difference
("card paid $0.75 less than the sale"), why, and who confirmed it (v1.9.5). A payment linked or confirmed later
is dated when the customer paid, not when it was linked, so it counts on the right day
(v1.9.7). After 5
minutes the register asks whether to keep waiting; a cancelled tap sale keeps its receipt
number and shows as cancelled, so the numbers never skip. Each cashier needs their own
Stripe login (Stripe's Terminal Operator role takes payments without refunds or dashboard
access).

**How-to videos.** The account tab (for cashiers: my account) starts with a walkthrough
video for that person's role: owner (developers see this one too), admin or cashier. They
live in `videos/`, outside the public site, so only someone signed in can play them. A
"new" tag shows until they press play. When the videos are re-made, replace the files in
`videos/` and bump `VIDEO_VERSION` in `src/routes/help.js` so everyone sees "new" again.

**Where gifts go.** Each free patty is linked to the oldest gifted patty still waiting, so
a receipt shows which of its gifted patties were given out, when, and by whom (the
person's email is shown masked, like `s***@example.com`).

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
| `/admin` | dashboard for owner, developer and admin (`/admin#team` opens a tab, `/admin#stock` the menu & stock tab) |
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
| The owner's full team screen (developer: everything except the owner's own account) | ✓ | ✓ | | |
| Send password reset links | ✓ | ✓ | | |
| Sign everyone out (lost tablet) | ✓ | ✓ | | |
| Delete accounts | ✓ anyone | ✓ anyone but the owner | cashiers only | |
| Menu & stock: see prices, drinks and stock | ✓ | ✓ | ✓ | counts on the register |
| Menu & stock: change prices, drinks and stock | ✓ | ✓ | if allowed | |
| Profit, break even, stock cost, events and other costs | ✓ | ✓ | with the menu & stock privilege | |
| Add people, invites, edit names and emails, change roles, pause or unpause | ✓ | ✓ (not the owner's account) | | |

There is one owner: the account made at `/setup`. Nobody can be added, invited or
promoted as a second owner, the owner can't step down, and nobody can delete their own
account. The developer has the same access as the owner (since v1.8.0, so setup
isn't held up), except that only the owner can change, pause or delete the owner's
own account. The owner can still pause the developer.

**Menu.** Every team page has a **menu** (top right) listing only the pages that
person can use: register, the dashboard tabs, my account, the customer pages and
sign out. The server checks every page and action anyway; hiding links is tidiness.

**Menu & stock** (dashboard tab). The patty price, patty stock, drinks (brand,
flavour, price, stock, warning level, on sale) and stock history. The owner can
give an admin the **menu & stock privilege** in that person's edit panel; it stays
on until the owner turns it off. The owner and developer always have it. Older
changes a developer made before v1.8.0 stay marked "testing" in stock history.

- **Stock goes down by itself.** Patties when handed over (cash sale, free code,
  pickup code). Drinks when paid for (cash sale or online order). A full refund puts
  an online order's drinks back if they weren't picked up.
- **Update stock** adds what you received; **stock count** sets the count after a count.
- **Patty stock starts "not counted yet".** Nothing shows sold out until the first
  stock count.
- **Left to sell** = patty stock, less patties already owed (waiting in the pool, and
  online pickups not collected yet). Orders and cash sales, for the customer and for
  the pool together, can't go past it. At 0, patties show sold out.
- **Once a drink has sold**, its brand and flavour are locked and it can't be deleted
  (so past sales keep their name). Untick "on sale" to hide it. Price can always change;
  past sales keep the price they were sold at.
- **What stock cost** (v1.8.0). Every delivery needs the **total paid** (tax and
  delivery included), and so does a new drink's starting stock. Each item keeps an
  **average cost each**: a new delivery blends in with what's left. Everything that
  goes out (sold, picked up, given free) is counted at that cost, and a stock count
  that comes up short records the missing ones as **lost**. The owner, developer and
  anyone with the menu & stock privilege see costs; the **stock cost** card shows
  today or this month.
- **A total that makes no sense is caught** (v1.9.1): under a cent each is refused
  (almost always the price of one typed as the total), $0.00 saves as a free delivery,
  and a cost each above the selling price asks "save anyway". Costs under a cent show
  with more digits ($0.0022), never $0.00.

**Offers** (settings tab, v1.9.0). Set up by the owner, the developer and anyone
with the menu & stock privilege. Two kinds:

- **Free drinks**: buy N patties, get free drinks the customer picks from the drinks
  you tick (e.g. "buy 2, get a free Grace or any drink up to $2.00" = tick those).
- **A patty price**: buy N patties for a set price (e.g. 2 for $8.50).

Each offer: once per sale or for every N patties; always, between dates or during an
event; at the register, online, or both; on or off. Rules:

- Only patties the customer takes count. **Patties for the pool never do.**
- **One offer per sale**: if more than one fits, the one that saves the most.
- A free drink is **optional**: the sale goes through without one.
- Every offer that's on is listed by name on the order page and the register (v1.9.3).
- **Case deals** (v1.11.0): a third kind of offer, "a case price". Tick drinks and give each its own case size and case price. A whole case of one flavour gets the case price; extras pay full price. The register and order page get a **+ case (N)** button on those drinks. Still one offer per sale.
- **Split · cash + card** (v1.10.0): the cashier types the cash part, and the card pays the rest by tap or scan to pay. Only the card part goes to Stripe (enter just that in the Stripe app). A split missed at the booth can be fixed on **tap payments to check**: "the rest was paid in cash". Receipts show both parts, and money counts the cash part as cash.
- The dashboard's activity list loads **50 more** at a time, and type buttons narrow it to sales, gifts & free patties, tap payments, or accounts & settings (v1.10.1).
- The register shows **break even** under its header: the event on today (else today). The owner and the menu & stock privilege see the dollars and can tap through to the today tab; cashiers see the bar and the patties to go (v1.9.8).
- The register and the order page show the offer as the sale is put together (and
  tag the drinks that are free); the server works the price out again from its own
  prices (`public/js/offers-calc.js` runs in both places, so they agree).
- Free drinks still come off stock and count their cost. Receipts show the offer as
  a line (`offer: Two patty deal −$2.00`); Stripe's page lists a free drink at $0.00
  and a patty price as its own line, so its receipt matches.

**Profit and break even** (today tab, v1.8.0). For the owner, the developer and
anyone with the menu & stock privilege; cashiers and other admins never see it.
A switch shows **today**, each **event** (from its first day until 2 weeks after its
last), or **this month**: taken in, cost of what went out, profit, free patties, a
break even bar, taken in by hour or day, how they paid and what sold.

- **Costs to cover** = stock that went out + lost + other costs + Stripe card fees.
- **Other costs** (settings tab): once on a date, every day, week or month (spread
  over their days from a start date), for an event (spread evenly over its days) or
  each day of an event. Changing or removing one changes past figures too.
- **Events** (settings tab): a name and its days; events can't overlap. Removing an
  event removes its costs.
- **Card fees** are read from Stripe for each card sale (needs Balance transactions:
  Read on the key). Cash sales have none.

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
src/services/money.js  profit, break even, events and other costs
src/services/offers.js offers: settings and which offers are on now
public/js/offers-calc.js  which offer a sale gets (server and pages)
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
