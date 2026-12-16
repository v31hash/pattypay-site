/* -----------------------------------------------------------------------
  REGISTER-API
  ------------------------------------------------------------------------ */
// The register screen. Every signed-in role can use it: redeem codes and
// record in-person (cash) sales, and email a free patty code to someone at
// the booth.
const express = require('express');
const config = require('../config');
const { getSettings } = require('../lib/settings');
const { HttpError, rateLimit, int, cleanEmail, maskEmail } = require('../lib/util');
const { requireRole } = require('../lib/sessions');
const { PERMS } = require('../services/accounts');
const pool = require('../services/pool');
const stock = require('../services/stock');
const receipts = require('../services/receipts');
const { canSend } = require('../services/email');

const router = express.Router();
router.use(requireRole(...PERMS.register));
const perUser = (req) => `u${req.user.id}`;

/* ---------- STATE ---------- */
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
  });
});

/* ---------- REDEEM ---------- */
router.post('/redeem', rateLimit('redeem', 60, 60, perUser), async (req, res) => {
  res.json(await pool.redeem(req.body?.code, req.user.id));
});

/* ---------- CASH-SALE ---------- */
// In-person checkout: the customer paid cash at the counter. A receipt is
// saved either way; it's emailed when they give an email.
router.post('/cash', rateLimit('cash', 60, 60, perUser), async (req, res) => {
  const s = await getSettings();
  const selfQty = int(req.body?.selfQty, 0, 50, 'Patties for the customer');
  const giftQty = int(req.body?.giftQty, 0, 50, 'Patties for the pool');
  const drinks = await stock.priceDrinks(req.body?.drinks);
  const email = cleanEmail(req.body?.email, { label: 'The receipt email' });
  if (selfQty + giftQty < 1 && !drinks.length) throw new HttpError(400, 'Add at least one patty or drink.');
  await stock.assertPattiesLeft(selfQty + giftQty);
  const order = await pool.createOrder({ channel: 'cash', selfQty, giftQty, priceCents: s.priceCents, recordedBy: req.user.id, email, drinks });
  const { order: paid } = await pool.markOrderPaid(order.id, { actorId: req.user.id });
  const sent = email ? await receipts.sendCashReceipt(order.id) : null;
  res.json({
    ok: true,
    receipt: receipts.receiptNo(paid.receipt_no),
    amountCents: order.amount_cents,
    lines: receipts.lines(paid, await stock.orderDrinks(order.id), 'them').map((l) => l.label),
    email,
    emailed: sent ? sent.sent : null,
  });
});

/* ---------- FREE-PATTY-FOR-SOMEONE ---------- */
// Staff type the person's email; the code goes to that email only, so the
// staff member never sees it.
router.post('/free-code', rateLimit('free-code', 20, 600, perUser), async (req, res) => {
  const email = cleanEmail(req.body?.email, { required: true, label: 'Their email' });
  if (!canSend()) throw new HttpError(503, "Email isn't set up on this server yet, so codes can't be emailed.");
  const voucher = await pool.issueFree({ email, actorId: req.user.id, settings: await getSettings() });
  const sent = await receipts.sendFreeCode(voucher);
  if (!sent.sent) {
    await pool.cancelVoucher(voucher.id);
    throw new HttpError(502, "The email didn't send, so no code was given out. Check the address and try again.");
  }
  res.json({ ok: true, sentTo: maskEmail(email), until: voucher.expires_at });
});

module.exports = router;
