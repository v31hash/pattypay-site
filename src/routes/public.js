// Anyone can use these: buying and gifting online, claiming a free patty,
// and checking an order or a voucher.
const express = require('express');
const config = require('../config');
const { query } = require('../db');
const { getSettings } = require('../lib/settings');
const { HttpError, rateLimit, ipHash, int } = require('../lib/util');
const { deviceId } = require('../lib/sessions');
const pool = require('../services/pool');
const { paymentMode, createCheckout } = require('../services/stripe');

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function onlineMode(s) {
  if (!s.onlinePayments) return null;
  return paymentMode();
}

router.get('/state', async (req, res) => {
  const s = await getSettings();
  const [numbers, today] = await Promise.all([pool.poolNumbers(), pool.todayStats()]);
  res.set('Cache-Control', 'no-store');
  res.json({
    businessName: s.businessName,
    priceCents: s.priceCents,
    currency: config.currency,
    boothOpen: s.boothOpen,
    available: numbers.available,
    giftedToday: today.gifted,
    onlinePayments: await onlineMode(s),
    maxSelfQty: s.maxSelfQty,
    maxGiftQty: s.maxGiftQty,
    voucherMinutes: s.voucherMinutes,
  });
});

// ---------------------------------------------------------------- online orders

router.post('/order', rateLimit('order', 10, 600), async (req, res) => {
  const s = await getSettings();
  const mode = await onlineMode(s);
  if (!mode) throw new HttpError(503, 'Online orders are not open yet. You can pay with cash at the booth.');
  // The server sets every price; the phone only says how many.
  const selfQty = int(req.body?.selfQty, 0, s.maxSelfQty, 'Patties for you');
  const giftQty = int(req.body?.giftQty, 0, s.maxGiftQty, 'Patties for the pool');
  if (selfQty + giftQty < 1) throw new HttpError(400, 'Choose at least one patty.');

  const order = await pool.createOrder({ channel: 'online', selfQty, giftQty, priceCents: s.priceCents });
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
    `SELECT id, channel, status, self_qty, gift_qty, amount_cents FROM orders
      WHERE id = ? AND channel = 'online' AND created_at > NOW() - INTERVAL 60 DAY`,
    [req.params.id],
  );
  if (!o) throw new HttpError(404, 'Not found.');
  const [pickup] = await query(
    `SELECT code, qty, status, expires_at FROM vouchers WHERE order_id = ? AND kind = 'pickup' ORDER BY id DESC LIMIT 1`,
    [o.id],
  );
  res.set('Cache-Control', 'no-store');
  res.json({
    status: o.status,
    selfQty: o.self_qty,
    giftQty: o.gift_qty,
    amountCents: o.amount_cents,
    currency: config.currency,
    pickup: pickup ? { code: pickup.code, qty: pickup.qty, status: pickup.status, expiresAt: pickup.expires_at } : null,
  });
});

// ---------------------------------------------------------------- free patties

const voucherView = (v) =>
  v && { code: v.code, status: v.status, createdAt: v.created_at, expiresAt: v.expires_at };

router.post('/claim', rateLimit('claim', 10, 600), async (req, res) => {
  const s = await getSettings();
  const r = await pool.claimFree({ deviceHash: deviceId(req, res), ipHash: ipHash(req), settings: s });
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
