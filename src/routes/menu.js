// Dashboard API for the "menu & stock" tab: patty price and stock, drinks,
// and stock history.
//   Everyone on the dashboard (owner, developer, admin) can see it.
//   Changing anything needs the owner or developer, or the menu & stock
//   privilege the owner gives an admin. Those same people see what stock
//   cost; a delivery needs what was paid for it (paidCents).
const express = require('express');
const { HttpError } = require('../lib/util');
const { requireRole } = require('../lib/sessions');
const { getSettings, updateSettings, priceNote } = require('../lib/settings');
const { query } = require('../db');
const { PERMS, canEditMenu } = require('../services/accounts');
const stock = require('../services/stock');

const router = express.Router();
router.use(requireRole(...PERMS.dashboard));
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const canEdit = (req, res, next) => {
  if (!canEditMenu(req.user)) throw new HttpError(403, 'You need the menu & stock privilege. Ask the owner.');
  next();
};
const drinkId = (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) throw new HttpError(404, 'No such drink.');
  return id;
};

router.get('/', async (req, res) => {
  const [overview, s] = await Promise.all([stock.menuOverview({ withCost: canEditMenu(req.user) }), getSettings()]);
  res.json({
    ...overview,
    patty: { ...overview.patty, priceCents: s.priceCents },
    canEdit: canEditMenu(req.user),
    testing: false,
  });
});

// -- patties

router.patch('/patty', canEdit, async (req, res) => {
  const { priceCents, warn } = req.body || {};
  if (priceCents !== undefined) {
    const before = (await getSettings()).priceCents;
    const after = (await updateSettings({ priceCents }, req.user.id)).priceCents;
    if (after !== before) await query("INSERT INTO ledger (type, actor_id, note) VALUES ('settings', ?, ?)", [req.user.id, priceNote(before, after)]);
  }
  if (warn !== undefined) await stock.setPattyWarn(warn);
  res.json({ ok: true });
});

router.post('/patty/stock', canEdit, async (req, res) => {
  const b = req.body || {};
  res.json(await stock.changeStock({ mode: b.mode, qty: b.qty, note: b.note, paid: b.paidCents, actor: req.user }));
});

// -- drinks

router.post('/drinks', canEdit, async (req, res) => {
  res.json(await stock.addDrink(req.body || {}, req.user));
});

router.patch('/drinks/:id', canEdit, async (req, res) => {
  res.json(await stock.updateDrink(drinkId(req), req.body || {}, req.user));
});

router.post('/drinks/:id/stock', canEdit, async (req, res) => {
  const b = req.body || {};
  res.json(await stock.changeStock({ drinkId: drinkId(req), mode: b.mode, qty: b.qty, note: b.note, paid: b.paidCents, actor: req.user }));
});

router.delete('/drinks/:id', canEdit, async (req, res) => {
  res.json(await stock.deleteDrink(drinkId(req), req.user));
});

module.exports = router;
