/* -----------------------------------------------------------------------
  POOL
  ------------------------------------------------------------------------ */
// The community pool and everything that moves it.
//
// pool.patties = gifted patties that are paid for and not handed out yet.
// A free voucher that is still open "holds" one of them, so
// available = patties - open free vouchers.
//
// Every change runs in a transaction that locks the pool row first, so two
// phones can never claim the same last patty.
//
// Gift tracking: each free patty is linked to the oldest gifted patty that
// is still waiting (first in, first out), so every receipt can show where
// its gifts went. Patties added by hand on the pool tab have no receipt.
const crypto = require('node:crypto');
const { query, tx } = require('../db');
const { HttpError, randomCode, dayStartUtc, dayEndUtc } = require('../lib/util');
const offers = require('./offers');
const stock = require('./stock');

const FREE_CODE_LEN = 4; // short-lived, typed at the register
const PICKUP_CODE_LEN = 6; // lasts for days, so longer

const lockPool = async (q) => (await q('SELECT patties FROM pool WHERE id = 1 FOR UPDATE'))[0].patties;
const expire = (q) => q(`UPDATE vouchers SET status = 'expired', closed_at = NOW() WHERE status = 'pending' AND expires_at <= NOW()`);
const heldCount = async (q) => (await q(`SELECT COUNT(*) AS n FROM vouchers WHERE status = 'pending' AND kind = 'free'`))[0].n;
const savePool = (q, patties) => q('UPDATE pool SET patties = ?, updated_at = NOW() WHERE id = 1', [patties]);

function ledger(q, row) {
  return q(
    'INSERT INTO ledger (at, type, patties_delta, cents, order_id, voucher_id, actor_id, note) VALUES (COALESCE(?, NOW()), ?, ?, ?, ?, ?, ?, ?)',
    [row.at || null, row.type, row.patties || 0, row.cents || 0, row.orderId || null, row.voucherId || null, row.actorId || null, row.note || null],
  );
}

// Inserts a voucher with a fresh code. The unique index on live codes
// catches the rare clash, and we simply try another code.
async function insertVoucher(q, v, codeLen) {
  for (let i = 0; i < 10; i++) {
    const code = randomCode(codeLen);
    try {
      const r = await q(
        `INSERT INTO vouchers (code, kind, qty, order_id, status, device_hash, ip_hash, email, gift_order_id, issued_by, expires_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ${v.expiresAt ? '?' : 'NOW() + INTERVAL ? MINUTE'})`,
        [code, v.kind, v.qty ?? 1, v.orderId || null, v.deviceHash || null, v.ipHash || null, v.email || null, v.giftOrderId || null, v.issuedBy || null, v.expiresAt || v.minutes],
      );
      return (await q('SELECT * FROM vouchers WHERE id = ?', [r.insertId]))[0];
    } catch (err) {
      if (err.code !== 'ER_DUP_ENTRY') throw err;
    }
  }
  throw new HttpError(503, 'Please try again.');
}

// The paid order whose gifted patties have waited longest, or null when the
// patty being given out was added by hand. A code that is open or used
// counts as taken; one that expired or was cancelled frees its patty again.
async function giftSource(q) {
  const [row] = await q(
    `SELECT o.id FROM orders o
      WHERE o.status = 'paid' AND o.gift_qty > 0
        AND o.gift_qty > (SELECT COUNT(*) FROM vouchers v WHERE v.gift_order_id = o.id AND v.status IN ('pending', 'redeemed'))
      ORDER BY o.paid_at, o.receipt_no LIMIT 1`,
  );
  return row ? row.id : null;
}

/* ---------- NUMBERS ---------- */

async function poolNumbers() {
  const [row] = await query(
    `SELECT p.patties,
            (SELECT COUNT(*) FROM vouchers WHERE status = 'pending' AND kind = 'free' AND expires_at > NOW()) AS held
       FROM pool p WHERE p.id = 1`,
  );
  return { patties: row.patties, held: row.held, available: Math.max(0, row.patties - row.held) };
}

async function todayStats() {
  const [row] = await query(
    `SELECT COALESCE(SUM(CASE WHEN type = 'gift' THEN patties_delta END), 0) AS gifted,
            COALESCE(SUM(CASE WHEN type = 'redeem' THEN 1 END), 0) AS claimed,
            COALESCE(SUM(CASE WHEN type = 'pickup' THEN 1 END), 0) AS pickups,
            COALESCE(SUM(CASE WHEN type IN ('gift', 'sale', 'refund') THEN cents END), 0) AS raised_cents
       FROM ledger WHERE at >= ?`,
    [dayStartUtc()],
  );
  return { gifted: Number(row.gifted), claimed: Number(row.claimed), pickups: Number(row.pickups), raisedCents: Number(row.raised_cents) };
}

/* ---------- ORDERS ---------- */

// drinks: [{ id, qty, priceCents }] from stock.priceDrinks (priced by the server).
// email: the customer's, for a cash receipt (optional).
// holdMinutes: scan to pay and tap to pay keep the patties and drinks
// aside this long. numberNow: tap to pay needs the receipt number before
// the payment, for the cashier to type in Stripe's note.
// The best offer that's on (one at most) is worked out here, from the
// server's own prices, and taken off the total.
async function createOrder({ channel, selfQty, giftQty, priceCents, recordedBy, email, drinks = [], holdMinutes = 0, numberNow = false }) {
  const id = crypto.randomUUID();
  const drinksCents = drinks.reduce((sum, d) => sum + d.qty * d.priceCents, 0);
  const deal = await offers.forSale({ channel, selfQty, drinks, pattyCents: priceCents });
  const o = deal.offer;
  await tx(async (q) => {
    await q(
      `INSERT INTO orders (id, channel, status, self_qty, gift_qty, price_cents, amount_cents, recorded_by, email, hold_until,
                           offer_id, offer_name, offer_kind, offer_patties, offer_price_cents, offer_times, discount_cents)
       VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ${holdMinutes ? 'NOW() + INTERVAL ? MINUTE' : '?'}, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        channel,
        selfQty,
        giftQty,
        priceCents,
        (selfQty + giftQty) * priceCents + drinksCents - deal.savingCents,
        recordedBy || null,
        email || null,
        holdMinutes || null,
        o ? o.id : null,
        o ? o.name : null,
        o ? o.kind : null,
        o ? o.patties : null,
        o ? o.priceCents : null,
        o ? o.times : null,
        deal.savingCents,
      ],
    );
    for (const d of drinks) {
      // A case deal: how many whole cases of this drink, at what case price.
      const cases = (deal.cases && deal.cases[d.id]) || 0;
      const c = cases && o && o.kind === 'case' ? (await offers.caseOf(o.id, d.id)) : null;
      await q('INSERT INTO order_drinks (order_id, drink_id, qty, price_cents, free_qty, case_qty, case_size, case_price_cents) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
        id, d.id, d.qty, d.priceCents, deal.free[d.id] || 0, c ? cases : 0, c ? c.size : null, c ? c.priceCents : null,
      ]);
    }
    if (numberNow) {
      await lockPool(q); // receipt numbers are handed out under the pool lock
      await q('UPDATE orders SET receipt_no = (SELECT n FROM (SELECT COALESCE(MAX(receipt_no), 1000) + 1 AS n FROM orders) x) WHERE id = ?', [id]);
    }
  });
  return (await query('SELECT * FROM orders WHERE id = ?', [id]))[0];
}

// Marks an order paid and applies it: it gets the next receipt number,
// gifted patties go into the pool, and an online order with patties for the
// buyer gets a pickup code. Safe to call twice (Stripe can send the same
// event more than once). The pool row is locked first, so receipt numbers
// never clash.
// paidAt: when the customer paid, if that wasn't just now (a tap payment
// linked by hand later): the sale, its stock and its gifts are dated then,
// so they count on the right day.
async function markOrderPaid(orderId, { paymentIntent, actorId, pickupDays = 30, paidAt = null } = {}) {
  const at = paidAt && !Number.isNaN(new Date(paidAt).getTime()) && new Date(paidAt) <= new Date() ? new Date(paidAt) : null;
  return tx(async (q) => {
    const patties = await lockPool(q);
    const r = await q(
      `UPDATE orders SET status = 'paid', paid_at = COALESCE(?, NOW()), stripe_payment_intent = COALESCE(?, stripe_payment_intent)
        WHERE id = ? AND status IN ('pending', 'expired', 'failed')`,
      [at, paymentIntent || null, orderId],
    );
    const [order] = await q('SELECT * FROM orders WHERE id = ?', [orderId]);
    if (!r.affectedRows) return { order, already: true };
    // A sale rung up at the register is the cashier's, even when Stripe
    // is what confirms it.
    if (!actorId && order.channel !== 'online') actorId = order.recorded_by;
    if (!order.receipt_no) {
      const [{ next }] = await q('SELECT COALESCE(MAX(receipt_no), 1000) + 1 AS next FROM orders');
      await q('UPDATE orders SET receipt_no = ? WHERE id = ?', [next, orderId]);
      order.receipt_no = next;
    }

    if (order.gift_qty > 0) {
      await savePool(q, patties + order.gift_qty);
      await ledger(q, { type: 'gift', patties: order.gift_qty, cents: order.gift_qty * order.price_cents, orderId, actorId, at, note: order.channel });
    }
    let pickup = null;
    const drinks = await stock.orderDrinks(orderId, q);
    const drinksCents = drinks.reduce((sum, d) => sum + d.qty * d.priceCents, 0);
    if (order.self_qty > 0 || drinks.length) {
      const what = [order.self_qty ? `${order.self_qty} for the buyer` : '', ...drinks.map((d) => `${d.qty} ${d.name}`)].filter(Boolean).join(', ');
      const offer = order.offer_name ? `, offer ${order.offer_name}` : '';
      await ledger(q, { type: 'sale', cents: order.self_qty * order.price_cents + drinksCents - (order.discount_cents || 0), orderId, actorId, at, note: `${order.channel}, ${what}${offer}`.slice(0, 250) });
      // Drinks come off stock once paid for.
      if (drinks.length) await stock.takeDrinks(q, orderId, { actorId, note: order.channel, at });
      // Cash and scan to pay buyers get their patty and drinks over the
      // counter (so the patties come off stock now); online buyers get a
      // pickup code.
      if (order.channel !== 'online') await stock.takePatties(q, order.self_qty, { kind: 'sale', actorId, at });
      else pickup = await insertVoucher(q, { kind: 'pickup', qty: order.self_qty, orderId, minutes: pickupDays * 24 * 60 }, PICKUP_CODE_LEN);
    }
    return { order, pickup };
  });
}

const markOrderStatus = (orderId, status) =>
  query(`UPDATE orders SET status = ? WHERE id = ? AND status = 'pending'`, [status, orderId]);

/* ---------- CARD-SALES-AT-THE-BOOTH ---------- */
// A scan to pay or tap to pay sale that wasn't paid: the cashier cancelled
// it, or its time ran out. For scan to pay it's only called once Stripe's
// page is closed, so it can't be paid afterwards. Nothing left stock, so
// there's nothing to put back. A cancelled tap sale keeps its receipt
// number (shown as cancelled), so the numbers never skip.
async function cancelCardSale(orderId, { actorId, why }) {
  return tx(async (q) => {
    const [o] = await q(`SELECT channel FROM orders WHERE id = ? AND channel IN ('booth', 'tap') AND status = 'pending' FOR UPDATE`, [orderId]);
    if (!o) return false;
    await q(`UPDATE orders SET status = 'expired', hold_until = NULL WHERE id = ?`, [orderId]);
    await ledger(q, { type: o.channel === 'tap' ? 'tapcancel' : 'qrcancel', orderId, actorId, note: why });
    return true;
  });
}

// Full refund or dispute: take the gifted patties back out of the pool
// (never the ones promised to open free vouchers) and cancel an unused
// pickup code. A partial refund is only noted: the owner decides.
async function refundOrder(orderId, { full, note }) {
  return tx(async (q) => {
    const patties = await lockPool(q);
    const [order] = await q('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId]);
    if (!order || order.status !== 'paid') return { skipped: true };
    if (!full) {
      await ledger(q, { type: 'note', orderId, note: `${note}: partial refund. Adjust the pool by hand if needed.` });
      return { partial: true, order };
    }
    await expire(q);
    const held = await heldCount(q);
    const takeBack = Math.min(order.gift_qty, Math.max(0, patties - held));
    await savePool(q, patties - takeBack);
    // Drinks not picked up yet go back into stock.
    const [openPickup] = await q(`SELECT id FROM vouchers WHERE order_id = ? AND kind = 'pickup' AND status = 'pending' LIMIT 1`, [orderId]);
    if (openPickup) await stock.returnDrinks(q, orderId, note);
    await q(`UPDATE vouchers SET status = 'cancelled', closed_at = NOW() WHERE order_id = ? AND status = 'pending'`, [orderId]);
    await q(`UPDATE orders SET status = 'refunded', refunded_at = NOW() WHERE id = ?`, [orderId]);
    const short = order.gift_qty - takeBack;
    await ledger(q, {
      type: 'refund',
      patties: -takeBack,
      cents: -order.amount_cents,
      orderId,
      note: short ? `${note}. ${short} gifted patties were already given out.` : note,
    });
    return { order, takeBack, short };
  });
}

/* ---------- FREE-PATTIES ---------- */

// Things both ways of getting a free patty check: a patty is waiting, the
// booth has patties, the email isn't a team member's and hasn't had one
// today. Runs inside the pool lock.
async function freeChecks(q, patties, email) {
  if (patties - (await heldCount(q)) < 1) throw new HttpError(409, "Every patty's been claimed for now.", { empty: true });
  if ((await stock.pattyStock(q)).soldOut) throw new HttpError(409, 'The booth has sold out of patties for now. Check back soon.', { soldOut: true });
  const [staff] = await q('SELECT id FROM users WHERE LOWER(email) = ? AND deleted_at IS NULL LIMIT 1', [email]);
  if (staff) throw new HttpError(403, "That email belongs to someone on the Patty Pay team. Team members can't get a free patty.", { staff: true });
  const [used] = await q(
    `SELECT COUNT(*) AS n FROM vouchers WHERE kind = 'free' AND email = ? AND status IN ('pending', 'redeemed') AND created_at >= ?`,
    [email, dayStartUtc()],
  );
  if (used.n) throw new HttpError(429, 'That email has had its free patty today. Come back tomorrow.', { emailUsed: true });
}

// From the free page on someone's phone. One free patty per email and one
// per phone (cookie) a day. A browser signed in to a team account can't
// claim at all, so staff can't use the free page for themselves.
async function claimFree({ email, deviceHash, ipHash, staffSignedIn, settings }) {
  if (!settings.boothOpen) throw new HttpError(409, 'The booth is closed right now. Come back when it opens.');
  if (staffSignedIn) throw new HttpError(403, "You're signed in to a team account. Team members can't claim a free patty.", { staff: true });
  return tx(async (q) => {
    const patties = await lockPool(q);
    await expire(q);

    // One open code per phone: hand back the one it already has.
    const [mine] = await q(`SELECT * FROM vouchers WHERE status = 'pending' AND kind = 'free' AND device_hash = ? LIMIT 1`, [deviceHash]);
    if (mine) return { voucher: mine, existing: true };

    await freeChecks(q, patties, email);
    const [phone] = await q(
      `SELECT COUNT(*) AS n FROM vouchers WHERE kind = 'free' AND device_hash = ? AND status IN ('pending', 'redeemed') AND created_at >= ?`,
      [deviceHash, dayStartUtc()],
    );
    if (phone.n) throw new HttpError(429, 'This phone has had its free patty today, even with another email. Come back tomorrow.', { phoneUsed: true });

    const voucher = await insertVoucher(
      q,
      { kind: 'free', deviceHash, ipHash, email, giftOrderId: await giftSource(q), minutes: settings.voucherMinutes },
      FREE_CODE_LEN,
    );
    return { voucher };
  });
}

// From the register: staff give a free patty to someone at the counter.
// The code is emailed to them as their record and redeemed straight away
// (see the free-patty route). No phone check (it's the staff member's
// device), but the email limit still applies, and no team member's email
// can be used, the sender's included.
async function issueFree({ email, actorId, settings }) {
  if (!settings.boothOpen) throw new HttpError(409, 'The booth is marked closed, so free patties are off. Open it in settings first.');
  return tx(async (q) => {
    const patties = await lockPool(q);
    await expire(q);
    await freeChecks(q, patties, email);
    const voucher = await insertVoucher(
      q,
      { kind: 'free', email, issuedBy: actorId, giftOrderId: await giftSource(q), expiresAt: dayEndUtc() },
      FREE_CODE_LEN,
    );
    return voucher;
  });
}

// The email didn't go out: the code can't reach anyone, so it's dropped.
const cancelVoucher = (id) => query(`UPDATE vouchers SET status = 'cancelled', closed_at = NOW() WHERE id = ? AND status = 'pending'`, [id]);

async function voucherForDevice(deviceHash) {
  const [v] = await query(
    `SELECT *, (status = 'pending' AND expires_at <= NOW()) AS lapsed FROM vouchers
      WHERE kind = 'free' AND device_hash = ? AND created_at > NOW() - INTERVAL 2 HOUR
      ORDER BY id DESC LIMIT 1`,
    [deviceHash],
  );
  if (v && v.lapsed) v.status = 'expired';
  return v || null;
}

async function cancelFree(deviceHash) {
  const r = await query(`UPDATE vouchers SET status = 'cancelled', closed_at = NOW() WHERE kind = 'free' AND device_hash = ? AND status = 'pending'`, [deviceHash]);
  return r.affectedRows > 0;
}

/* ---------- REGISTER ---------- */

// counter: a free patty given from the register's "email and redeem"
// button, so the activity line says where it went.
async function redeem(rawCode, actorId, { counter = false } = {}) {
  const code = String(rawCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length !== FREE_CODE_LEN && code.length !== PICKUP_CODE_LEN) {
    throw new HttpError(400, 'Free patty codes have 4 characters, pickup codes have 6.');
  }
  return tx(async (q) => {
    const patties = await lockPool(q);
    await expire(q);
    const [v] = await q('SELECT * FROM vouchers WHERE live_code = ? FOR UPDATE', [code]);
    if (!v) {
      const [last] = await q('SELECT status FROM vouchers WHERE code = ? ORDER BY id DESC LIMIT 1', [code]);
      const why = { redeemed: 'was already used', expired: 'has expired', cancelled: 'was cancelled' }[last?.status];
      throw new HttpError(404, why ? `${code} ${why}.` : `No open code ${code}.`);
    }
    await q(`UPDATE vouchers SET status = 'redeemed', closed_at = NOW(), redeemed_by = ? WHERE id = ?`, [actorId, v.id]);
    let drinks = [];
    if (v.kind === 'free') {
      await savePool(q, patties - 1);
      await ledger(q, { type: 'redeem', patties: -1, voucherId: v.id, actorId, note: counter ? 'counter' : null });
      await stock.takePatties(q, 1, { kind: 'free', actorId });
    } else {
      drinks = await stock.orderDrinks(v.order_id, q);
      const what = [v.qty ? `${v.qty} for the buyer` : '', ...drinks.map((d) => `${d.qty} ${d.name}`)].filter(Boolean).join(', ');
      await ledger(q, { type: 'pickup', voucherId: v.id, orderId: v.order_id, actorId, note: what.slice(0, 250) });
      await stock.takePatties(q, v.qty, { kind: 'pickup', actorId });
    }
    const [gift] = v.gift_order_id ? await q('SELECT receipt_no FROM orders WHERE id = ?', [v.gift_order_id]) : [];
    return {
      kind: v.kind,
      qty: v.qty,
      code,
      voucherId: v.id,
      giftReceiptNo: gift ? gift.receipt_no : null,
      drinks: drinks.map((d) => ({ name: d.name, qty: d.qty })),
    };
  });
}

// A free patty given at the counter that didn't go out after all: the one
// who gave it can put it back in the pool within 10 minutes. The code is
// marked cancelled, so the gift it came from is waiting again and that
// email can get a free patty again today.
const PUT_BACK_MINUTES = 10;
async function putBack(voucherId, actorId) {
  return tx(async (q) => {
    const patties = await lockPool(q);
    const [v] = await q(
      `SELECT * FROM vouchers WHERE id = ? AND kind = 'free' AND status = 'redeemed' AND issued_by = ? AND redeemed_by = ?
          AND closed_at > NOW() - INTERVAL ? MINUTE FOR UPDATE`,
      [voucherId, actorId, actorId, PUT_BACK_MINUTES],
    );
    if (!v) throw new HttpError(409, `Only the free patty you just gave can be put back, within ${PUT_BACK_MINUTES} minutes. Ask an admin to correct the pool instead.`);
    await q(`UPDATE vouchers SET status = 'cancelled' WHERE id = ?`, [v.id]);
    await savePool(q, patties + 1);
    await stock.returnPatties(q, 1, { kind: 'putback', actorId });
    await ledger(q, { type: 'putback', patties: 1, voucherId: v.id, actorId });
    return { code: v.code };
  });
}

// Owner/admin correction (a miscount), always with a reason.
async function adjust({ patties: delta, note, actorId }) {
  return tx(async (q) => {
    const patties = await lockPool(q);
    await expire(q);
    const held = await heldCount(q);
    if (patties + delta < held) throw new HttpError(409, `Can't go below the ${held} patties held by open free codes.`);
    await savePool(q, patties + delta);
    await ledger(q, { type: 'adjust', patties: delta, actorId, note });
    return { patties: patties + delta };
  });
}

async function openFreeVouchers() {
  return query(
    `SELECT code, created_at, expires_at FROM vouchers
      WHERE status = 'pending' AND kind = 'free' AND expires_at > NOW() ORDER BY id DESC LIMIT 50`,
  );
}

async function recentActivity(limit) {
  return activityPage({ limit });
}

// The activity list's kinds, for the dashboard's type buttons.
const ACTIVITY_KINDS = {
  sales: ['sale', 'refund', 'pickup', 'qrcancel', 'tapcancel', 'taplink'],
  free: ['gift', 'redeem', 'freesent', 'putback', 'adjust'],
  tap: ['tapcancel', 'taplink'],
  team: ['account', 'signin', 'settings', 'note'],
};

// A page of activity, newest first: before an id (show more) or after one
// (new since), of one kind or all.
async function activityPage({ kind = 'all', before = null, after = null, limit = 50 } = {}) {
  const where = [];
  const args = [];
  const types = ACTIVITY_KINDS[kind];
  if (types) {
    where.push(`l.type IN (${types.map(() => '?').join(', ')})`);
    args.push(...types);
  }
  if (before) {
    where.push('l.id < ?');
    args.push(before);
  }
  if (after) {
    where.push('l.id > ?');
    args.push(after);
  }
  return query(
    `SELECT l.id, l.at, l.type, l.patties_delta, l.cents, l.note,
            TRIM(CONCAT(u.first_name, ' ', u.last_name)) AS actor, u.role AS actor_role, v.code,
            o.receipt_no, o.channel, g.receipt_no AS gift_receipt_no
       FROM ledger l
       LEFT JOIN users u ON u.id = l.actor_id
       LEFT JOIN vouchers v ON v.id = l.voucher_id
       LEFT JOIN orders o ON o.id = l.order_id
       LEFT JOIN orders g ON g.id = v.gift_order_id AND l.type = 'redeem'
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY l.id DESC LIMIT ?`,
    [...args, limit],
  );
}

async function activityCount(kind = 'all') {
  const types = ACTIVITY_KINDS[kind];
  const [r] = types
    ? await query(`SELECT COUNT(*) AS n FROM ledger WHERE type IN (${types.map(() => '?').join(', ')})`, types)
    : await query('SELECT COUNT(*) AS n FROM ledger');
  return Number(r.n);
}

module.exports = {
  activityPage,
  activityCount,
  ACTIVITY_KINDS,
  poolNumbers,
  todayStats,
  createOrder,
  markOrderPaid,
  markOrderStatus,
  cancelCardSale,
  cancelBooth: cancelCardSale,
  refundOrder,
  claimFree,
  issueFree,
  cancelVoucher,
  voucherForDevice,
  cancelFree,
  redeem,
  putBack,
  PUT_BACK_MINUTES,
  adjust,
  openFreeVouchers,
  recentActivity,
  FREE_CODE_LEN,
  PICKUP_CODE_LEN,
};
