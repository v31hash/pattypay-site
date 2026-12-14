// The register screen. Every signed-in role can use it: redeem codes and
// record in-person (cash) sales.
const express = require('express');
const config = require('../config');
const { getSettings } = require('../lib/settings');
const { HttpError, rateLimit, int } = require('../lib/util');
const { requireRole } = require('../lib/sessions');
const { PERMS } = require('../services/accounts');
const pool = require('../services/pool');

const router = express.Router();
router.use(requireRole(...PERMS.register));
const perUser = (req) => `u${req.user.id}`;

router.get('/state', async (req, res) => {
  const s = await getSettings();
  const [numbers, today, vouchers, activity] = await Promise.all([
    pool.poolNumbers(),
    pool.todayStats(),
    pool.openFreeVouchers(),
    pool.recentActivity(15),
  ]);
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
  });
});

router.post('/redeem', rateLimit('redeem', 60, 60, perUser), async (req, res) => {
  res.json(await pool.redeem(req.body?.code, req.user.id));
});

// In-person checkout: the customer paid cash at the counter.
router.post('/cash', rateLimit('cash', 60, 60, perUser), async (req, res) => {
  const s = await getSettings();
  const selfQty = int(req.body?.selfQty, 0, 50, 'Patties for the customer');
  const giftQty = int(req.body?.giftQty, 0, 50, 'Patties for the pool');
  if (selfQty + giftQty < 1) throw new HttpError(400, 'Add at least one patty.');
  const order = await pool.createOrder({ channel: 'cash', selfQty, giftQty, priceCents: s.priceCents, recordedBy: req.user.id });
  await pool.markOrderPaid(order.id, { actorId: req.user.id });
  res.json({ ok: true, amountCents: order.amount_cents });
});

module.exports = router;
