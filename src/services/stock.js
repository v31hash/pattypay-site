// Drinks, and the stock count of patties and drinks at the booth.
//
// Patty stock lives on the pool row (pool.stock), so it is locked together
// with the pool. NULL means "not counted yet": nothing shows sold out until
// the first stock count. Drink stock lives on each drink row.
//
// Stock goes down by itself:
//   patties: when one is handed over (cash sale for the customer, a free
//            code or a pickup code redeemed at the register)
//   drinks:  when they are paid for (cash sale, or an online order)
// A full refund of an online order puts its drinks back if they were not
// picked up yet. Stock never goes below 0.
//
// Cost: each item keeps cost_each, the average cost of one, from what was
// paid on each delivery. Everything that goes out (sold, handed over free,
// lost in a count) is logged at that cost, so stock_log.cost adds up to
// what stock cost over any stretch of time.
const { query, tx } = require('../db');
const { HttpError, dayStartUtc, localYmd, startUtcOf } = require('../lib/util');

const MAX_DRINK_QTY = 10; // of one drink, per order
const MAX_STOCK = 100000;
const drinkName = (d) => `${d.brand} ${d.flavour}`;

// The cost of n items at an average cost each (null when no cost yet).
const costOf = (each, n) => (each === null || each === undefined ? null : Number(each) * n);

// row.at: when it happened, if not now (a payment linked later is dated
// when the customer paid).
function log(q, row) {
  return q('INSERT INTO stock_log (at, drink_id, kind, delta, after, note, actor_id, testing, cost) VALUES (COALESCE(?, NOW()), ?, ?, ?, ?, ?, ?, ?, ?)', [
    row.at || null,
    row.drinkId || null,
    row.kind,
    row.delta,
    row.after,
    row.note ? String(row.note).slice(0, 200) : null,
    row.actorId || null,
    row.testing ? 1 : 0,
    row.cost === null || row.cost === undefined ? null : Math.round(row.cost * 10000) / 10000,
  ]);
}

// What was paid for a delivery, in cents (tax and delivery included).
// $0 is a free (donated) delivery. Anything else under a cent each is
// almost always the price of one typed as the total, so it's refused.
function paidCents(v, label = 'What you paid', qty = 1) {
  if (v === undefined || v === null || v === '') throw new HttpError(400, `${label} is needed for every delivery.`);
  const cents = wholeNumber(v, `${label} (in cents)`, 0, 100000000);
  if (cents > 0 && cents / qty < 1) {
    const one = `$${(cents / 100).toFixed(2)}`;
    throw new HttpError(400, `That's less than a cent each. Total paid is the whole bill for all ${qty}: if one costs ${one}, the total is $${((cents * qty) / 100).toFixed(2)}.`);
  }
  return cents;
}

// Changes were once marked "testing" when a developer made them. The
// developer now has the owner's access, so nothing new is marked; older
// rows keep their mark.
const isTesting = () => false;

function wholeNumber(v, label, min, max) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${label} must be a whole number from ${min} to ${max}.`);
  return n;
}

function cleanText(v, label, max) {
  const s = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (!s) throw new HttpError(400, `Enter the ${label}.`);
  if (s.length > max) throw new HttpError(400, `The ${label} can be at most ${max} characters.`);
  return s;
}

// ---------------------------------------------------------------- customers and the register

const drinkView = (d) => ({
  id: d.id,
  brand: d.brand,
  flavour: d.flavour,
  priceCents: d.price_cents,
  stock: d.stock,
  soldOut: d.stock <= 0,
  // "only 6 left" once a drink reaches its warning level
  left: d.stock > 0 && d.stock <= d.warn_at ? d.stock : null,
});

// Drinks in a scan to pay or tap to pay sale that's waiting for the card
// are kept aside, so another sale can't take the last one meanwhile.
const HELD_DRINKS_SQL = `(SELECT COALESCE(SUM(od.qty), 0) FROM order_drinks od JOIN orders o ON o.id = od.order_id
                           WHERE od.drink_id = d.id AND o.channel IN ('booth', 'tap') AND o.status = 'pending' AND o.hold_until > NOW())`;
const HELD_PATTIES_SQL = `(SELECT COALESCE(SUM(self_qty + gift_qty), 0) FROM orders
                            WHERE channel IN ('booth', 'tap') AND status = 'pending' AND hold_until > NOW())`;
const unheld = (d) => ({ ...d, stock: d.stock - Number(d.held || 0) });

async function drinksForSale() {
  const rows = await query(`SELECT d.*, ${HELD_DRINKS_SQL} AS held FROM drinks d WHERE d.on_sale = 1 ORDER BY d.brand, d.flavour`);
  return rows.map((d) => drinkView(unheld(d)));
}

async function pattyStock(q = query) {
  const [p] = await q('SELECT stock, stock_warn FROM pool WHERE id = 1');
  return { stock: p.stock, warn: p.stock_warn, tracked: p.stock !== null, soldOut: p.stock !== null && p.stock <= 0 };
}

// Patties that can still be sold: the stock count, less the patties already
// owed (waiting in the pool for free claims, and online pickups not
// collected yet, and scan to pay sales whose QR is up). null = stock not
// counted yet, so no limit.
async function pattiesLeft(q = query) {
  const [r] = await q(
    `SELECT p.stock, p.patties,
            (SELECT COALESCE(SUM(qty), 0) FROM vouchers WHERE kind = 'pickup' AND status = 'pending' AND expires_at > NOW()) AS pickups,
            ${HELD_PATTIES_SQL} AS held
       FROM pool p WHERE p.id = 1`,
  );
  if (r.stock === null) return null;
  return Math.max(0, r.stock - r.patties - Number(r.pickups) - Number(r.held));
}

// Throws if an order would sell more patties than are left.
async function assertPattiesLeft(n, q = query) {
  if (n <= 0) return;
  const left = await pattiesLeft(q);
  if (left === null || n <= left) return;
  throw new HttpError(409, left <= 0 ? 'Patties are sold out right now.' : `Only ${left} ${left === 1 ? 'patty' : 'patties'} left right now.`, { pattiesLeft: left });
}

// Reads the drinks in a request ([{ id, qty }]) and prices them from the
// database: the phone only says which and how many. Checks each one is on
// sale and in stock.
async function priceDrinks(items, q = query) {
  if (items === undefined || items === null) return [];
  if (!Array.isArray(items) || items.length > 30) throw new HttpError(400, 'Bad drinks list.');
  const want = new Map();
  for (const it of items) {
    const id = Number(it && it.id);
    if (!Number.isInteger(id) || id < 1) throw new HttpError(400, 'Bad drinks list.');
    want.set(id, (want.get(id) || 0) + wholeNumber(it.qty, 'A drink quantity', 0, MAX_DRINK_QTY));
  }
  for (const [id, n] of want) if (!n) want.delete(id);
  if (!want.size) return [];
  const rows = await q(`SELECT d.*, ${HELD_DRINKS_SQL} AS held FROM drinks d WHERE d.id IN (${[...want.keys()].map(() => '?').join(', ')})`, [...want.keys()]);
  const byId = new Map(rows.map((r) => [r.id, unheld(r)]));
  const out = [];
  for (const [id, qty] of want) {
    const d = byId.get(id);
    if (!d) throw new HttpError(409, "One of those drinks isn't on the menu any more. Refresh and try again.");
    // More than 10 only by the case: up to 5 cases of a drink that has one.
    const most = d.case_size ? Math.max(MAX_DRINK_QTY, d.case_size * 5) : MAX_DRINK_QTY;
    if (qty > most) throw new HttpError(400, `At most ${most} of one drink per order.`);
    if (!d.on_sale) throw new HttpError(409, `${drinkName(d)} isn't on sale right now.`);
    if (d.stock < qty) throw new HttpError(409, d.stock <= 0 ? `${drinkName(d)} is sold out.` : `Only ${d.stock} ${drinkName(d)} left.`);
    out.push({ id, qty, priceCents: d.price_cents, name: drinkName(d) });
  }
  return out;
}

// What an order bought, for the thanks page and the register.
async function orderDrinks(orderId, q = query) {
  const rows = await q(
    `SELECT od.qty, od.price_cents, od.free_qty, od.case_qty, od.case_size, od.case_price_cents, d.brand, d.flavour
       FROM order_drinks od JOIN drinks d ON d.id = od.drink_id
      WHERE od.order_id = ? ORDER BY d.brand, d.flavour`,
    [orderId],
  );
  return rows.map((r) => ({
    name: drinkName(r),
    qty: r.qty,
    priceCents: r.price_cents,
    freeQty: r.free_qty || 0,
    caseQty: r.case_qty || 0,
    caseSize: r.case_size || null,
    casePriceCents: r.case_price_cents || null,
  }));
}

// Takes an order's drinks out of stock (inside the payment transaction).
async function takeDrinks(q, orderId, { actorId, note, at }) {
  const rows = await q(
    `SELECT od.drink_id, od.qty, d.stock, d.cost_each FROM order_drinks od JOIN drinks d ON d.id = od.drink_id
      WHERE od.order_id = ? FOR UPDATE`,
    [orderId],
  );
  for (const r of rows) {
    const after = Math.max(0, r.stock - r.qty);
    await q('UPDATE drinks SET stock = ? WHERE id = ?', [after, r.drink_id]);
    await log(q, { drinkId: r.drink_id, kind: 'sale', delta: after - r.stock, after, actorId, note, at, cost: costOf(r.cost_each, after - r.stock) });
  }
}

// Puts a refunded order's drinks back (they were never handed over).
async function returnDrinks(q, orderId, note) {
  const rows = await q(
    `SELECT od.drink_id, od.qty, d.stock, d.cost_each FROM order_drinks od JOIN drinks d ON d.id = od.drink_id
      WHERE od.order_id = ? FOR UPDATE`,
    [orderId],
  );
  for (const r of rows) {
    await q('UPDATE drinks SET stock = ? WHERE id = ?', [r.stock + r.qty, r.drink_id]);
    await log(q, { drinkId: r.drink_id, kind: 'refund', delta: r.qty, after: r.stock + r.qty, note, cost: costOf(r.cost_each, r.qty) });
  }
}

// Takes handed-over patties out of stock. The caller has locked the pool row.
async function takePatties(q, n, { kind, actorId, at }) {
  if (n <= 0) return;
  const [p] = await q('SELECT stock, cost_each FROM pool WHERE id = 1');
  if (p.stock === null) return; // not counted yet
  const after = Math.max(0, p.stock - n);
  await q('UPDATE pool SET stock = ? WHERE id = 1', [after]);
  await log(q, { kind, delta: after - p.stock, after, actorId, at, cost: costOf(p.cost_each, after - p.stock) });
}

// A free patty that didn't go out after all goes back on the shelf.
async function returnPatties(q, n, { kind, actorId }) {
  const [p] = await q('SELECT stock, cost_each FROM pool WHERE id = 1');
  if (p.stock === null || n <= 0) return;
  await q('UPDATE pool SET stock = ? WHERE id = 1', [p.stock + n]);
  await log(q, { kind, delta: n, after: p.stock + n, actorId, cost: costOf(p.cost_each, n) });
}

// ---------------------------------------------------------------- dashboard: menu & stock

// A drink is "in use" once it's in a paid (or refunded) order, or in an
// online checkout that could still be paid (Stripe checkouts close after
// 30 minutes; an hour leaves room). A checkout that was never finished
// doesn't count, so it doesn't lock the drink.
const IN_USE_SQL = `(SELECT COUNT(*) FROM order_drinks od JOIN orders o ON o.id = od.order_id
                      WHERE od.drink_id = d.id
                        AND (o.status IN ('paid', 'refunded') OR (o.status = 'pending' AND o.created_at > NOW() - INTERVAL 1 HOUR)))`;

// What stock cost over a stretch of time (UTC 'YYYY-MM-DD HH:MM:SS'):
// bought (deliveries), the cost of what went out (sold, picked up, given
// free), and what was lost in stock counts. In cents.
const OUT_KINDS = ['sale', 'free', 'pickup', 'putback', 'refund'];
async function stockCostBetween(from, to = null) {
  const [r] = await query(
    `SELECT COALESCE(SUM(CASE WHEN kind IN ('received', 'added') AND cost > 0 THEN cost END), 0) AS bought,
            COUNT(CASE WHEN kind IN ('received', 'added') AND cost > 0 THEN 1 END) AS deliveries,
            COALESCE(-SUM(CASE WHEN kind IN (${OUT_KINDS.map(() => '?').join(', ')}) THEN cost END), 0) AS out_cost,
            COALESCE(-SUM(CASE WHEN kind = 'count' AND cost < 0 THEN cost END), 0) AS lost
       FROM stock_log WHERE at >= ? ${to ? 'AND at < ?' : ''}`,
    [...OUT_KINDS, from, ...(to ? [to] : [])],
  );
  const round = (n) => Math.round(Number(n));
  return { boughtCents: round(r.bought), deliveries: Number(r.deliveries), outCents: round(r.out_cost), lostCents: round(r.lost) };
}

// withCost: the owner, developer and anyone with the menu & stock
// privilege see what stock cost; others don't.
async function menuOverview({ withCost = false } = {}) {
  const [[p], drinks, history] = await Promise.all([
    query('SELECT patties, stock, stock_warn, cost_each FROM pool WHERE id = 1'),
    query(
      `SELECT d.*,
              COALESCE((SELECT SUM(od.qty) FROM order_drinks od JOIN orders o ON o.id = od.order_id
                         WHERE od.drink_id = d.id AND o.status IN ('paid', 'refunded')), 0) AS sold,
              ${IN_USE_SQL} AS used
         FROM drinks d ORDER BY d.brand, d.flavour`,
    ),
    // Received stock, stock counts, new drinks, refunds and anything that hit 0.
    query(
      `SELECT l.at, l.kind, l.delta, l.after, l.note, l.testing, l.drink_id, l.cost,
              d.brand, d.flavour, TRIM(CONCAT(u.first_name, ' ', u.last_name)) AS actor
         FROM stock_log l
         LEFT JOIN drinks d ON d.id = l.drink_id
         LEFT JOIN users u ON u.id = l.actor_id
        WHERE l.kind IN ('received', 'count', 'added', 'refund') OR l.after = 0
        ORDER BY l.id DESC LIMIT 30`,
    ),
  ]);
  const each = (v) => (withCost && v !== null ? Number(v) : null);
  const value = (v, n) => (withCost && v !== null && n > 0 ? Math.round(Number(v) * n) : withCost && n <= 0 ? 0 : null);
  const out = {
    patty: {
      stock: p.stock,
      warn: p.stock_warn,
      poolWaiting: p.patties,
      left: await pattiesLeft(),
      costEach: each(p.cost_each),
      valueCents: p.stock === null ? null : value(p.cost_each, p.stock),
    },
    drinks: drinks.map((d) => ({
      ...drinkView(d),
      warnAt: d.warn_at,
      onSale: Boolean(d.on_sale),
      sold: Number(d.sold),
      // Once a drink is sold (or in an open checkout), its name stays and it
      // can't be deleted.
      locked: Number(d.used) > 0,
      costEach: each(d.cost_each),
      valueCents: value(d.cost_each, d.stock),
    })),
    brands: [...new Set(drinks.map((d) => d.brand))],
    history: history.map((h) => ({
      at: h.at,
      kind: h.kind,
      delta: h.delta,
      after: h.after,
      note: h.note,
      testing: Boolean(h.testing),
      item: h.drink_id ? (h.brand ? drinkName(h) : 'a deleted drink') : 'patties',
      actor: h.actor || null,
      costCents: withCost && h.cost !== null ? Math.round(Number(h.cost)) : null,
    })),
  };
  if (withCost) {
    const today = localYmd();
    const [day, month] = await Promise.all([stockCostBetween(dayStartUtc()), stockCostBetween(startUtcOf(`${today.slice(0, 8)}01`))]);
    const nowCents = (out.patty.valueCents || 0) + out.drinks.reduce((sum, d) => sum + (d.valueCents || 0), 0);
    out.stockCost = { nowCents, today: day, month };
  }
  return out;
}

// "update stock" (stock received) or "stock count" (set to what was counted).
// A delivery needs what was paid for it (paidCents, tax and delivery
// included): the average cost each blends the new stock with what's left.
// A count only fixes the number: the average stays, and what's missing is
// logged as lost at that cost.
async function changeStock({ drinkId, mode, qty, note, paid, actor }) {
  if (mode !== 'received' && mode !== 'count') throw new HttpError(400, 'Choose update stock or stock count.');
  const n = wholeNumber(qty, mode === 'received' ? 'The number received' : 'The number counted', mode === 'received' ? 1 : 0, MAX_STOCK);
  const cents = mode === 'received' ? paidCents(paid, 'What you paid', n) : null;
  const cleanNote = String(note || '').trim().slice(0, 200) || null;
  return tx(async (q) => {
    let cur;
    let each;
    if (drinkId) {
      const [d] = await q('SELECT stock, cost_each FROM drinks WHERE id = ? FOR UPDATE', [drinkId]);
      if (!d) throw new HttpError(404, 'No such drink.');
      cur = d.stock;
      each = d.cost_each;
    } else {
      const [pr] = await q('SELECT stock, cost_each FROM pool WHERE id = 1 FOR UPDATE');
      cur = pr.stock;
      each = pr.cost_each;
    }
    const before = cur === null ? 0 : cur;
    const after = mode === 'received' ? before + n : n;
    if (after > MAX_STOCK) throw new HttpError(400, 'That is more stock than the app can hold.');
    if (mode === 'count' && cur !== null && after === cur) throw new HttpError(400, 'That matches the app. Nothing to change.');
    let nextEach = each === null ? null : Number(each);
    let cost;
    if (mode === 'received') {
      // Stock on hand with no cost yet (from before costs were kept) doesn't
      // blend in: the new average is this delivery's.
      nextEach = nextEach === null || before <= 0 ? cents / n : (nextEach * before + cents) / after;
      cost = cents;
    } else {
      cost = costOf(each, after - before);
    }
    const table = drinkId ? 'drinks' : 'pool';
    await q(`UPDATE ${table} SET stock = ?, cost_each = ? WHERE id = ?`, [after, nextEach === null ? null : Math.round(nextEach * 10000) / 10000, drinkId || 1]);
    await log(q, { drinkId, kind: mode, delta: after - before, after, note: cleanNote, actorId: actor.id, testing: isTesting(actor), cost });
    return { stock: after, costEach: nextEach };
  });
}

async function addDrink(body, actor) {
  const brand = cleanText(body.brand, 'brand', 40);
  const flavour = cleanText(body.flavour, 'flavour', 60);
  const priceCents = wholeNumber(body.priceCents, 'The price in cents', 0, 10000);
  const stock = wholeNumber(body.stock ?? 0, 'The starting stock', 0, MAX_STOCK);
  const warnAt = wholeNumber(body.warnAt ?? 6, 'The warning level', 0, 10000);
  // Starting stock is a delivery too, so it needs what was paid for it.
  const cents = stock > 0 ? paidCents(body.paidCents, 'What you paid for the starting stock', stock) : null;
  const each = stock > 0 ? Math.round((cents / stock) * 10000) / 10000 : null;
  return tx(async (q) => {
    // Same brand typed with different capitals counts as one brand.
    const [same] = await q('SELECT brand FROM drinks WHERE LOWER(brand) = LOWER(?) LIMIT 1', [brand]);
    const r = await q('INSERT INTO drinks (brand, flavour, price_cents, stock, warn_at, cost_each) VALUES (?, ?, ?, ?, ?, ?)', [
      same ? same.brand : brand,
      flavour,
      priceCents,
      stock,
      warnAt,
      each,
    ]).catch((err) => {
      if (err.code === 'ER_DUP_ENTRY') throw new HttpError(409, `${brand} ${flavour} is already on the menu.`);
      throw err;
    });
    await log(q, { drinkId: r.insertId, kind: 'added', delta: stock, after: stock, actorId: actor.id, testing: isTesting(actor), cost: cents });
    return { id: r.insertId };
  });
}

// Brand and flavour can change only until the drink is sold, so past sales
// never change name. Price, warning level and "on sale" always can.
async function updateDrink(id, body, actor) {
  const [d] = await query(
    `SELECT d.*, ${IN_USE_SQL} AS used FROM drinks d WHERE d.id = ?`,
    [id],
  );
  if (!d) throw new HttpError(404, 'No such drink.');
  const next = { brand: d.brand, flavour: d.flavour, price_cents: d.price_cents, warn_at: d.warn_at, on_sale: d.on_sale };
  if (body.brand !== undefined) next.brand = cleanText(body.brand, 'brand', 40);
  if (body.flavour !== undefined) next.flavour = cleanText(body.flavour, 'flavour', 60);
  if ((next.brand !== d.brand || next.flavour !== d.flavour) && Number(d.used) > 0) {
    throw new HttpError(409, 'This drink has sales, so its brand and flavour stay as they are. Add a new drink instead.');
  }
  if (body.priceCents !== undefined) next.price_cents = wholeNumber(body.priceCents, 'The price in cents', 0, 10000);
  if (body.warnAt !== undefined) next.warn_at = wholeNumber(body.warnAt, 'The warning level', 0, 10000);
  if (body.onSale !== undefined) {
    if (typeof body.onSale !== 'boolean') throw new HttpError(400, 'onSale must be true or false.');
    next.on_sale = body.onSale ? 1 : 0;
  }
  await query('UPDATE drinks SET brand = ?, flavour = ?, price_cents = ?, warn_at = ?, on_sale = ? WHERE id = ?', [
    next.brand,
    next.flavour,
    next.price_cents,
    next.warn_at,
    next.on_sale,
    id,
  ]).catch((err) => {
    if (err.code === 'ER_DUP_ENTRY') throw new HttpError(409, `${next.brand} ${next.flavour} is already on the menu.`);
    throw err;
  });
  const changed = [];
  if (next.brand !== d.brand || next.flavour !== d.flavour) changed.push(`renamed ${drinkName(d)} to ${drinkName(next)}`);
  if (next.price_cents !== d.price_cents) changed.push(`${drinkName(next)} price ${d.price_cents} → ${next.price_cents} cents`);
  if (next.on_sale !== d.on_sale) changed.push(`${drinkName(next)} ${next.on_sale ? 'back on sale' : 'taken off sale'}`);
  if (changed.length) {
    await query("INSERT INTO ledger (type, actor_id, note) VALUES ('settings', ?, ?)", [
      actor.id,
      `${changed.join('; ')}${isTesting(actor) ? ' (testing)' : ''}`.slice(0, 250),
    ]);
  }
  return { ok: true };
}

async function deleteDrink(id, actor) {
  const [d] = await query(`SELECT d.*, ${IN_USE_SQL} AS used FROM drinks d WHERE d.id = ?`, [id]);
  if (!d) throw new HttpError(404, 'No such drink.');
  if (Number(d.used) > 0) throw new HttpError(409, 'This drink has sales, so it can only be taken off sale.');
  // Only checkouts that were never paid can still mention it: clear those.
  await query('DELETE FROM order_drinks WHERE drink_id = ?', [id]);
  await query('DELETE FROM drinks WHERE id = ?', [id]);
  await query("INSERT INTO ledger (type, actor_id, note) VALUES ('settings', ?, ?)", [
    actor.id,
    `deleted the drink ${drinkName(d)}${isTesting(actor) ? ' (testing)' : ''}`,
  ]);
  return { ok: true };
}

async function setPattyWarn(warn) {
  const n = wholeNumber(warn, 'The warning level', 0, 10000);
  await query('UPDATE pool SET stock_warn = ? WHERE id = 1', [n]);
  return n;
}

// For the "to do" list on the today tab.
async function lowStock() {
  const [[p], drinks] = await Promise.all([
    query('SELECT stock, stock_warn FROM pool WHERE id = 1'),
    query('SELECT brand, flavour, stock FROM drinks WHERE on_sale = 1 AND stock <= warn_at ORDER BY stock, brand, flavour'),
  ]);
  const out = [];
  if (p.stock !== null && p.stock <= p.stock_warn) out.push(p.stock <= 0 ? 'patties (sold out)' : `patties (${p.stock} left)`);
  for (const d of drinks) out.push(`${drinkName(d)} (${d.stock <= 0 ? 'sold out' : `${d.stock} left`})`);
  return out;
}

module.exports = {
  MAX_DRINK_QTY,
  drinkName,
  drinksForSale,
  pattyStock,
  pattiesLeft,
  assertPattiesLeft,
  priceDrinks,
  orderDrinks,
  takeDrinks,
  returnDrinks,
  takePatties,
  returnPatties,
  menuOverview,
  stockCostBetween,
  OUT_KINDS,
  changeStock,
  addDrink,
  updateDrink,
  deleteDrink,
  setPattyWarn,
  lowStock,
};
