/* -----------------------------------------------------------------------
  PUBLIC-API
  ------------------------------------------------------------------------ */
// Anyone can use these: buying and gifting online, claiming a free patty,
// and checking an order or a voucher.
const express = require('express');
const config = require('../config');
const { query } = require('../db');
const { getSettings } = require('../lib/settings');
const { HttpError, rateLimit, ipHash, int, cleanEmail } = require('../lib/util');
const { deviceId } = require('../lib/sessions');
const pool = require('../services/pool');
const stock = require('../services/stock');
const receipts = require('../services/receipts');
const offers = require('../services/offers');
const { paymentMode, createCheckout } = require('../services/stripe');

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function onlineMode(s) {
  if (!s.onlinePayments) return null;
  return paymentMode();
}

/* ---------- STATE ---------- */
router.get('/state', async (req, res) => {
  const s = await getSettings();
  const [numbers, today, drinks, patty, left, live] = await Promise.all([
    pool.poolNumbers(),
    pool.todayStats(),
    stock.drinksForSale(),
    stock.pattyStock(),
    stock.pattiesLeft(),
    offers.live('online'),
  ]);
  res.set('Cache-Control', 'no-store');
  res.json({
    businessName: s.businessName,
    priceCents: s.priceCents,
    currency: config.currency,
    boothOpen: s.boothOpen,
    // Only whether free patties are waiting, never how many.
    poolWaiting: numbers.available > 0,
    giftedToday: today.gifted,
    onlinePayments: await onlineMode(s),
    maxSelfQty: s.maxSelfQty,
    maxGiftQty: s.maxGiftQty,
    voucherMinutes: s.voucherMinutes,
    // Sold out at the booth: no "for me" patties and no free claims.
    pattySoldOut: patty.soldOut,
    // How many patties can still be bought (for me + for the pool). null = no limit.
    pattiesLeft: left,
    drinks: drinks.map(({ stock: _left, ...d }) => d), // exact counts stay private
    maxDrinkQty: stock.MAX_DRINK_QTY,
    // Offers on now: the page shows them as the order is put together; the
    // server works the price out again (public/js/offers-calc.js).
    offers: live,
  });
});

/* ---------- ONLINE-ORDERS ---------- */

router.post('/order', rateLimit('order', 10, 600), async (req, res) => {
  const s = await getSettings();
  const mode = await onlineMode(s);
  if (!mode) throw new HttpError(503, 'Online orders are not open yet. You can pay with cash at the booth.');
  // The server sets every price; the phone only says how many.
  const selfQty = int(req.body?.selfQty, 0, s.maxSelfQty, 'Patties for you');
  const giftQty = int(req.body?.giftQty, 0, s.maxGiftQty, 'Patties for the pool');
  const drinks = await stock.priceDrinks(req.body?.drinks);
  if (selfQty + giftQty < 1 && !drinks.length) throw new HttpError(400, 'Choose at least one patty or drink.');
  await stock.assertPattiesLeft(selfQty + giftQty);

  const order = await pool.createOrder({ channel: 'online', selfQty, giftQty, priceCents: s.priceCents, drinks });
  if (mode === 'demo') return res.json({ demo: true, orderId: order.id });
  res.json({ url: await createCheckout(order) });
});

// Local testing only: pretend Stripe confirmed the payment.
router.post('/order/:id/demo-pay', async (req, res) => {
  if (!config.allowDemoPayments || paymentMode() !== 'demo') throw new HttpError(404, 'Not found.');
  if (!UUID.test(req.params.id)) throw new HttpError(404, 'Not found.');
  const s = await getSettings();
  await pool.markOrderPaid(req.params.id, { pickupDays: s.pickupDays });
  res.json({ ok: true });
});

// The thanks page checks here until the payment is confirmed. The order id
// is a random UUID only the buyer has (it's in their success link).
router.get('/order/:id', async (req, res) => {
  if (!UUID.test(req.params.id)) throw new HttpError(404, 'Not found.');
  const [o] = await query(
    `SELECT id, receipt_no, channel, status, self_qty, gift_qty, price_cents, amount_cents, paid_at, offer_name, discount_cents FROM orders
      WHERE id = ? AND channel IN ('online', 'booth') AND created_at > NOW() - INTERVAL 60 DAY`,
    [req.params.id],
  );
  if (!o) throw new HttpError(404, 'Not found.');
  const [pickup] = await query(
    `SELECT code, qty, status, expires_at FROM vouchers WHERE order_id = ? AND kind = 'pickup' ORDER BY id DESC LIMIT 1`,
    [o.id],
  );
  const drinks = await stock.orderDrinks(o.id);
  res.set('Cache-Control', 'no-store');
  res.json({
    status: o.status,
    channel: o.channel,
    receipt: receipts.receiptNo(o.receipt_no),
    paidAt: o.paid_at,
    lines: receipts.lines(o, drinks),
    selfQty: o.self_qty,
    giftQty: o.gift_qty,
    amountCents: o.amount_cents,
    currency: config.currency,
    drinks: drinks.map((d) => ({ name: d.name, qty: d.qty })),
    pickup: pickup ? { code: pickup.code, qty: pickup.qty, status: pickup.status, expiresAt: pickup.expires_at } : null,
  });
});

/* ---------- FREE-PATTIES ---------- */

const voucherView = (v) =>
  v && { code: v.code, status: v.status, createdAt: v.created_at, expiresAt: v.expires_at };

router.post('/claim', rateLimit('claim', 10, 600), async (req, res) => {
  const s = await getSettings();
  const email = cleanEmail(req.body?.email, { required: true, label: 'Your email' });
  const r = await pool.claimFree({
    email,
    deviceHash: deviceId(req, res),
    ipHash: ipHash(req),
    staffSignedIn: Boolean(req.user), // a team account is signed in on this browser
    settings: s,
  });
  res.json({ voucher: voucherView(r.voucher), existing: Boolean(r.existing) });
});

router.get('/voucher', async (req, res) => {
  const v = await pool.voucherForDevice(deviceId(req, res));
  res.set('Cache-Control', 'no-store');
  res.json({ voucher: v && v.status !== 'cancelled' ? voucherView(v) : null });
});

router.post('/voucher/cancel', async (req, res) => {
  await pool.cancelFree(deviceId(req, res));
  res.json({ ok: true });
});

module.exports = router;
