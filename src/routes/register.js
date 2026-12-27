/* -----------------------------------------------------------------------
  REGISTER-API
  ------------------------------------------------------------------------ */
// The register screen. Every signed-in role can use it: redeem codes,
// record in-person sales (cash, or card by scan to pay), and give a free
// patty to someone at the counter.
const express = require('express');
const config = require('../config');
const { getSettings } = require('../lib/settings');
const { HttpError, rateLimit, int, cleanEmail, maskEmail } = require('../lib/util');
const { requireRole } = require('../lib/sessions');
const { PERMS, canEditMenu } = require('../services/accounts');
const money = require('../services/money');
const pool = require('../services/pool');
const stock = require('../services/stock');
const receipts = require('../services/receipts');
const offers = require('../services/offers');
const { canSend } = require('../services/email');
const { query } = require('../db');
const { paymentMode, createCheckout, closeBoothCheckout, checkBoothCheckout, checkTapPayments } = require('../services/stripe');
const tap = require('../services/tap');
const qr = require('../lib/qr');

const router = express.Router();
router.use(requireRole(...PERMS.register));
const perUser = (req) => `u${req.user.id}`;

/* ---------- STATE ---------- */
// The break-even box at the top of the register.
router.get('/break-even', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const withMoney = canEditMenu(req.user);
  res.json({ ...(await money.registerBreakEven(withMoney)), withMoney });
});

router.get('/state', async (req, res) => {
  const s = await getSettings();
  const [numbers, today, vouchers, activity, drinks, patty] = await Promise.all([
    pool.poolNumbers(),
    pool.todayStats(),
    pool.openFreeVouchers(),
    pool.recentActivity(15),
    stock.drinksForSale(),
    stock.pattyStock(),
  ]);
  const left = await stock.pattiesLeft();
  sweepBooth();
  // A QR this person put up that's still open, so it comes back after a
  // page reload.
  const [openQr] = await query(
    `SELECT id FROM orders WHERE channel = 'booth' AND status = 'pending' AND hold_until > NOW() AND recorded_by = ?
      ORDER BY created_at DESC LIMIT 1`,
    [req.user.id],
  );
  const [openTap] = await query(
    `SELECT id FROM orders WHERE channel = 'tap' AND status = 'pending' AND recorded_by = ? ORDER BY created_at DESC LIMIT 1`,
    [req.user.id],
  );
  res.set('Cache-Control', 'no-store');
  res.json({
    user: { name: req.user.name, role: req.user.role, dashboard: PERMS.dashboard.includes(req.user.role) },
    pool: numbers,
    today,
    vouchers,
    activity,
    priceCents: s.priceCents,
    currency: config.currency,
    boothOpen: s.boothOpen,
    maxSelfQty: s.maxSelfQty,
    maxGiftQty: s.maxGiftQty,
    pattyStock: patty.stock, // null = not counted yet
    pattiesLeft: left, // stock less patties owed to the pool and pickups
    drinks,
    canEmail: canSend(), // receipts and free codes can be emailed
    canScanToPay: Boolean(paymentMode()), // card payments are set up
    openQr: openQr ? openQr.id : null,
    openTap: openTap ? openTap.id : null,
    tapPromptMinutes: TAP_PROMPT_MINUTES,
    qrMinutes: QR_MINUTES,
    putBackMinutes: pool.PUT_BACK_MINUTES,
    offers: await offers.live('register'), // offers on now at the register
  });
});

/* ---------- REDEEM ---------- */
router.post('/redeem', rateLimit('redeem', 60, 60, perUser), async (req, res) => {
  res.json(await pool.redeem(req.body?.code, req.user.id));
});

/* ---------- CASH-SALE ---------- */
// What the cashier rang up, checked and priced by the server.
async function readSale(body) {
  const selfQty = int(body?.selfQty, 0, 50, 'Patties for the customer');
  const giftQty = int(body?.giftQty, 0, 50, 'Patties for the pool');
  const drinks = await stock.priceDrinks(body?.drinks);
  if (selfQty + giftQty < 1 && !drinks.length) throw new HttpError(400, 'Add at least one patty or drink.');
  await stock.assertPattiesLeft(selfQty + giftQty);
  return { selfQty, giftQty, drinks };
}

// In-person checkout: the customer paid cash at the counter. A receipt is
// saved either way; it's emailed when they give an email.
router.post('/cash', rateLimit('cash', 60, 60, perUser), async (req, res) => {
  const s = await getSettings();
  const email = cleanEmail(req.body?.email, { label: 'The receipt email' });
  const { selfQty, giftQty, drinks } = await readSale(req.body);
  // Cash received is optional; when given it must cover the total.
  const raw = req.body && req.body.cashCents;
  const cashCents = raw === undefined || raw === null || raw === '' ? null : Number(raw);
  if (cashCents !== null && (!Number.isInteger(cashCents) || cashCents < 0 || cashCents > 10000000)) throw new HttpError(400, 'Cash received must be an amount in dollars.');
  const order = await pool.createOrder({ channel: 'cash', selfQty, giftQty, priceCents: s.priceCents, recordedBy: req.user.id, email, drinks });
  if (cashCents !== null && cashCents < order.amount_cents) {
    await query("DELETE FROM order_drinks WHERE order_id = ?", [order.id]);
    await query("DELETE FROM orders WHERE id = ? AND status = 'pending'", [order.id]);
    throw new HttpError(400, `That's not enough: $${((order.amount_cents - cashCents) / 100).toFixed(2)} short.`);
  }
  if (cashCents !== null) await query('UPDATE orders SET cash_cents = ? WHERE id = ?', [cashCents, order.id]);
  const { order: paid } = await pool.markOrderPaid(order.id, { actorId: req.user.id });
  const sent = email ? await receipts.sendCashReceipt(order.id) : null;
  res.json({
    ok: true,
    receipt: receipts.receiptNo(paid.receipt_no),
    amountCents: order.amount_cents,
    cashCents,
    changeCents: cashCents === null ? null : cashCents - order.amount_cents,
    lines: receipts.lines(paid, await stock.orderDrinks(order.id), 'them').map((l) => l.label),
    email,
    emailed: sent ? sent.sent : null,
  });
});

/* ---------- SCAN-TO-PAY ---------- */
// Card sales at the booth: the register shows a QR, the customer scans it
// and pays on Stripe's page on their own phone. The sale only counts once
// Stripe confirms it. The QR works for QR_MINUTES, then the sale is
// cancelled and Stripe's page is closed so it can't be paid later.
const QR_MINUTES = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function boothOrder(id) {
  if (!UUID.test(String(id))) throw new HttpError(404, 'No such sale.');
  const [o] = await query(
    `SELECT *, GREATEST(0, TIMESTAMPDIFF(SECOND, NOW(), hold_until)) AS seconds_left FROM orders WHERE id = ? AND channel = 'booth'`,
    [id],
  );
  if (!o) throw new HttpError(404, 'No such sale.');
  return o;
}

/* ---------- SPLIT ---------- */
// Split purchase: part cash, the rest by card (tap or scan to pay). The
// cash part must leave something for the card. A bad amount drops the sale.
function splitAsked(body) {
  const raw = body && body.splitCashCents;
  return raw === undefined || raw === null || raw === '' ? null : Number(raw);
}
async function applySplit(order, cashCents) {
  if (cashCents === null) return;
  if (!Number.isInteger(cashCents) || cashCents < 1 || cashCents >= order.amount_cents) {
    await query('DELETE FROM order_drinks WHERE order_id = ?', [order.id]);
    await query("DELETE FROM orders WHERE id = ? AND status = 'pending'", [order.id]);
    throw new HttpError(400, `The cash part must be more than $0 and less than the $${(order.amount_cents / 100).toFixed(2)} total.`);
  }
  await query('UPDATE orders SET split_cash_cents = ? WHERE id = ?', [cashCents, order.id]);
  order.split_cash_cents = cashCents;
}

// Where the sale stands. A sale whose time ran out (or that the cashier
// cancels) is closed in Stripe first: if the customer paid at that very
// moment, it counts as paid.
async function boothStatus(id, { cancelBy } = {}) {
  let o = await boothOrder(id);
  if (o.status === 'pending') {
    const timedOut = Number(o.seconds_left) <= 0;
    if (cancelBy || timedOut) {
      const r = await closeBoothCheckout(o);
      if (r === 'closed') await pool.cancelBooth(o.id, { actorId: cancelBy || o.recorded_by, why: cancelBy ? 'cancelled' : 'timed out' });
    } else {
      await checkBoothCheckout(o).catch((err) => console.warn('stripe check failed:', err.message));
    }
    o = await boothOrder(id);
  }
  const drinks = await stock.orderDrinks(o.id);
  const view = {
    id: o.id,
    status: o.status === 'pending' ? 'waiting' : o.status === 'paid' ? 'paid' : 'cancelled',
    secondsLeft: o.status === 'pending' ? Number(o.seconds_left) : 0,
    amountCents: o.amount_cents,
    cardCents: o.amount_cents - (o.split_cash_cents || 0),
    splitCashCents: o.split_cash_cents || 0,
    selfQty: o.self_qty,
    giftQty: o.gift_qty,
    drinks: drinks.map((d) => ({ name: d.name, qty: d.qty })),
  };
  if (o.status === 'paid') {
    view.receipt = receipts.receiptNo(o.receipt_no);
    view.poolAvailable = (await pool.poolNumbers()).available;
  }
  return view;
}

// Closes scan to pay sales whose time ran out while no register was
// watching them (the page was closed), so Stripe's page can't be paid
// later. Runs in the background from the register's regular check.
let sweeping = false;
function sweepBooth() {
  if (sweeping) return;
  sweeping = true;
  query(`SELECT id, channel FROM orders WHERE channel IN ('booth', 'tap') AND status = 'pending' AND hold_until <= NOW() LIMIT 5`)
    .then((rows) =>
      Promise.all(
        rows.map((r) =>
          r.channel === 'tap'
            ? pool.cancelCardSale(r.id, { why: 'timed out' })
            : boothStatus(r.id).catch((err) => console.warn('scan to pay close failed:', err.message)),
        ),
      ),
    )
    .catch(() => {})
    .finally(() => {
      sweeping = false;
    });
}

router.post('/qr', rateLimit('qr', 30, 60, perUser), async (req, res) => {
  const mode = paymentMode();
  if (!mode) throw new HttpError(503, "Card payments aren't set up yet, so scan to pay is off. Take cash for now.");
  const s = await getSettings();
  const { selfQty, giftQty, drinks } = await readSale(req.body);
  const order = await pool.createOrder({
    channel: 'booth', selfQty, giftQty, priceCents: s.priceCents, recordedBy: req.user.id, drinks, holdMinutes: QR_MINUTES,
  });
  await applySplit(order, splitAsked(req.body));
  try {
    if (mode === 'demo') await query('UPDATE orders SET checkout_url = ? WHERE id = ?', [`${config.publicOrigin}/paid?o=${order.id}&demo=1`, order.id]);
    else await createCheckout(order);
  } catch (err) {
    await pool.cancelBooth(order.id, { actorId: req.user.id, why: 'stripe error' });
    throw err.status ? err : new HttpError(502, "Stripe didn't answer, so no QR was made. Try again, or take cash.");
  }
  res.json(await boothStatus(order.id));
});

router.get('/qr/:id', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await boothStatus(req.params.id));
});

// The QR itself: a short link to this server (/q/<sale>), which sends the
// phone on to Stripe's page while the sale is open. Short links make a
// simpler QR that phones read faster.
router.get('/qr/:id/code.svg', async (req, res) => {
  const o = await boothOrder(req.params.id);
  res.set('Cache-Control', 'no-store');
  res.type('image/svg+xml').send(qr.svg(`${config.publicOrigin}/q/${o.id}`));
});

router.post('/qr/:id/cancel', async (req, res) => {
  res.json(await boothStatus(req.params.id, { cancelBy: req.user.id }));
});

/* ---------- TAP-TO-PAY ---------- */
// The cashier takes the card in Stripe's own phone app, with the receipt
// number in the note; the sale is matched when Stripe reports the payment
// (see services/tap.js). After TAP_PROMPT_MINUTES the register asks whether
// to keep waiting; a sale nobody looks at is cancelled after
// TAP_HOLD_MINUTES, and a payment that comes later goes on the owner's
// "tap payments to check" list.
const TAP_PROMPT_MINUTES = 5;
const TAP_HOLD_MINUTES = 30;

async function tapOrder(id) {
  if (!UUID.test(String(id))) throw new HttpError(404, 'No such sale.');
  const [o] = await query(
    `SELECT *, TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age FROM orders WHERE id = ? AND channel = 'tap'`,
    [id],
  );
  if (!o) throw new HttpError(404, 'No such sale.');
  return o;
}

async function tapStatus(id) {
  const o = await tapOrder(id);
  // Asks Stripe in the background; the next check shows what it found.
  if (o.status === 'pending') checkTapPayments(o.created_at).catch((err) => console.warn('stripe check failed:', err.message));
  const drinks = await stock.orderDrinks(o.id);
  const view = {
    id: o.id,
    receipt: receipts.receiptNo(o.receipt_no),
    status: o.status === 'pending' ? 'waiting' : o.status === 'paid' ? 'paid' : 'cancelled',
    ageSeconds: Number(o.age),
    amountCents: o.amount_cents,
    cardCents: o.amount_cents - (o.split_cash_cents || 0),
    splitCashCents: o.split_cash_cents || 0,
    selfQty: o.self_qty,
    giftQty: o.gift_qty,
    drinks: drinks.map((d) => ({ name: d.name, qty: d.qty })),
    match: o.tap_match,
  };
  if (o.status === 'paid') view.poolAvailable = (await pool.poolNumbers()).available;
  return view;
}

router.post('/tap', rateLimit('tap', 30, 60, perUser), async (req, res) => {
  if (!paymentMode()) throw new HttpError(503, "Card payments aren't set up yet, so tap to pay is off. Take cash for now.");
  const s = await getSettings();
  const { selfQty, giftQty, drinks } = await readSale(req.body);
  const order = await pool.createOrder({
    channel: 'tap', selfQty, giftQty, priceCents: s.priceCents, recordedBy: req.user.id, drinks, holdMinutes: TAP_HOLD_MINUTES, numberNow: true,
  });
  await applySplit(order, splitAsked(req.body));
  res.json(await tapStatus(order.id));
});

router.get('/tap/:id', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await tapStatus(req.params.id));
});

router.post('/tap/:id/cancel', async (req, res) => {
  const o = await tapOrder(req.params.id);
  if (o.status === 'pending') await pool.cancelCardSale(o.id, { actorId: req.user.id, why: 'cancelled' });
  res.json(await tapStatus(o.id));
});

// Local testing only (no Stripe): pretend Stripe reported a tap payment.
router.post('/tap-demo', async (req, res) => {
  if (!config.allowDemoPayments || paymentMode() !== 'demo') throw new HttpError(404, 'Not found.');
  const amount = int(req.body?.amountCents, 1, 1000000, 'The amount');
  const result = await tap.handlePayment({
    id: `pi_demo_${Date.now()}${Math.floor(Math.random() * 1000)}`,
    status: 'succeeded',
    amount,
    amount_received: amount,
    currency: config.currency,
    payment_method_types: [req.body?.interac ? 'interac_present' : 'card_present'],
    description: req.body?.note ? String(req.body.note).slice(0, 100) : null,
    metadata: {},
    // ago: seconds in the past, to test payments linked later
    created: Math.floor(Date.now() / 1000) - (Number.isInteger(req.body?.ago) && req.body.ago > 0 ? Math.min(req.body.ago, 7 * 86400) : 0),
  });
  res.json({ result });
});

/* ---------- FREE-PATTY-FOR-SOMEONE ---------- */
// "Email and redeem": staff type the person's email, the code is emailed to
// them as their record and redeemed straight away, so the patty is handed
// over now. If the email doesn't send, nothing is given out.
router.post('/free-code', rateLimit('free-code', 20, 600, perUser), async (req, res) => {
  const email = cleanEmail(req.body?.email, { required: true, label: 'Their email' });
  if (!canSend()) throw new HttpError(503, "Email isn't set up on this server yet, so free patties can't be emailed.");
  const voucher = await pool.issueFree({ email, actorId: req.user.id, settings: await getSettings() });
  const sent = await receipts.sendFreeCode(voucher);
  if (!sent.sent) {
    await pool.cancelVoucher(voucher.id);
    throw new HttpError(502, "The email didn't send, so no free patty was given out. Check the address and try again.");
  }
  const given = await pool.redeem(voucher.code, req.user.id, { counter: true });
  res.json({
    ok: true,
    code: given.code,
    voucherId: given.voucherId,
    giftReceipt: given.giftReceiptNo ? receipts.receiptNo(given.giftReceiptNo) : null,
    sentTo: maskEmail(email),
  });
});

// The patty didn't go out after all: back into the pool.
router.post('/free/:id/put-back', rateLimit('put-back', 20, 600, perUser), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) throw new HttpError(404, 'No such free patty.');
  res.json({ ok: true, ...(await pool.putBack(id, req.user.id)) });
});

module.exports = router;
