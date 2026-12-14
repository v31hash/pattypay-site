// The community pool and everything that moves it.
//
// pool.patties = gifted patties that are paid for and not handed out yet.
// A free voucher that is still open "holds" one of them, so
// available = patties - open free vouchers.
//
// Every change runs in a transaction that locks the pool row first, so two
// phones can never claim the same last patty.
const crypto = require('node:crypto');
const { query, tx } = require('../db');
const { HttpError, randomCode, dayStartUtc } = require('../lib/util');

const FREE_CODE_LEN = 4; // short-lived, typed at the register
const PICKUP_CODE_LEN = 6; // lasts for days, so longer

const lockPool = async (q) => (await q('SELECT patties FROM pool WHERE id = 1 FOR UPDATE'))[0].patties;
const expire = (q) => q(`UPDATE vouchers SET status = 'expired', closed_at = NOW() WHERE status = 'pending' AND expires_at <= NOW()`);
const heldCount = async (q) => (await q(`SELECT COUNT(*) AS n FROM vouchers WHERE status = 'pending' AND kind = 'free'`))[0].n;
const savePool = (q, patties) => q('UPDATE pool SET patties = ?, updated_at = NOW() WHERE id = 1', [patties]);

function ledger(q, row) {
  return q(
    'INSERT INTO ledger (type, patties_delta, cents, order_id, voucher_id, actor_id, note) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [row.type, row.patties || 0, row.cents || 0, row.orderId || null, row.voucherId || null, row.actorId || null, row.note || null],
  );
}

// Inserts a voucher with a fresh code. The unique index on live codes
// catches the rare clash, and we simply try another code.
async function insertVoucher(q, v, codeLen) {
  for (let i = 0; i < 10; i++) {
    const code = randomCode(codeLen);
    try {
      const r = await q(
        `INSERT INTO vouchers (code, kind, qty, order_id, status, device_hash, ip_hash, expires_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, NOW() + INTERVAL ? MINUTE)`,
        [code, v.kind, v.qty || 1, v.orderId || null, v.deviceHash || null, v.ipHash || null, v.minutes],
      );
      return (await q('SELECT * FROM vouchers WHERE id = ?', [r.insertId]))[0];
    } catch (err) {
      if (err.code !== 'ER_DUP_ENTRY') throw err;
    }
  }
  throw new HttpError(503, 'Please try again.');
}

// ---------------------------------------------------------------- numbers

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

// ---------------------------------------------------------------- orders

async function createOrder({ channel, selfQty, giftQty, priceCents, recordedBy }) {
  const id = crypto.randomUUID();
  await query(
    `INSERT INTO orders (id, channel, status, self_qty, gift_qty, price_cents, amount_cents, recorded_by)
     VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)`,
    [id, channel, selfQty, giftQty, priceCents, (selfQty + giftQty) * priceCents, recordedBy || null],
  );
  return (await query('SELECT * FROM orders WHERE id = ?', [id]))[0];
}

// Marks an order paid and applies it: gifted patties go into the pool, and
// an online order with patties for the buyer gets a pickup code. Safe to
// call twice (Stripe can send the same event more than once).
async function markOrderPaid(orderId, { paymentIntent, actorId, pickupDays = 30 } = {}) {
  return tx(async (q) => {
    const patties = await lockPool(q);
    const r = await q(
      `UPDATE orders SET status = 'paid', paid_at = NOW(), stripe_payment_intent = COALESCE(?, stripe_payment_intent)
        WHERE id = ? AND status IN ('pending', 'expired', 'failed')`,
      [paymentIntent || null, orderId],
    );
    const [order] = await q('SELECT * FROM orders WHERE id = ?', [orderId]);
    if (!r.affectedRows) return { order, already: true };

    if (order.gift_qty > 0) {
      await savePool(q, patties + order.gift_qty);
      await ledger(q, { type: 'gift', patties: order.gift_qty, cents: order.gift_qty * order.price_cents, orderId, actorId, note: order.channel });
    }
    let pickup = null;
    if (order.self_qty > 0) {
      await ledger(q, { type: 'sale', cents: order.self_qty * order.price_cents, orderId, actorId, note: `${order.channel}, ${order.self_qty} for the buyer` });
      // Cash buyers get their patty over the counter; online buyers get a code.
      if (order.channel === 'online') {
        pickup = await insertVoucher(q, { kind: 'pickup', qty: order.self_qty, orderId, minutes: pickupDays * 24 * 60 }, PICKUP_CODE_LEN);
      }
    }
    return { order, pickup };
  });
}

const markOrderStatus = (orderId, status) =>
  query(`UPDATE orders SET status = ? WHERE id = ? AND status = 'pending'`, [status, orderId]);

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

// ---------------------------------------------------------------- free patties

async function claimFree({ deviceHash, ipHash, settings }) {
  if (!settings.boothOpen) throw new HttpError(409, 'The booth is closed right now. Come back when it opens.');
  return tx(async (q) => {
    const patties = await lockPool(q);
    await expire(q);

    // One open voucher per phone: hand back the one it already has.
    const [mine] = await q(`SELECT * FROM vouchers WHERE status = 'pending' AND kind = 'free' AND device_hash = ? LIMIT 1`, [deviceHash]);
    if (mine) return { voucher: mine, existing: true };

    if (patties - (await heldCount(q)) < 1) throw new HttpError(409, "Every patty's been claimed for now.", { empty: true });

    if (settings.perDeviceDaily > 0) {
      const [row] = await q(
        `SELECT COUNT(*) AS n FROM vouchers WHERE kind = 'free' AND device_hash = ? AND status IN ('pending', 'redeemed') AND created_at >= ?`,
        [deviceHash, dayStartUtc()],
      );
      if (row.n >= settings.perDeviceDaily) throw new HttpError(429, "You've had your free patty for today. Ask at the register if you need help.");
    }

    const voucher = await insertVoucher(q, { kind: 'free', deviceHash, ipHash, minutes: settings.voucherMinutes }, FREE_CODE_LEN);
    return { voucher };
  });
}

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

// ---------------------------------------------------------------- register

async function redeem(rawCode, actorId) {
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
    if (v.kind === 'free') {
      await savePool(q, patties - 1);
      await ledger(q, { type: 'redeem', patties: -1, voucherId: v.id, actorId });
    } else {
      await ledger(q, { type: 'pickup', voucherId: v.id, orderId: v.order_id, actorId, note: `${v.qty} for the buyer` });
    }
    return { kind: v.kind, qty: v.qty, code };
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
  return query(
    `SELECT l.id, l.at, l.type, l.patties_delta, l.cents, l.note,
            TRIM(CONCAT(u.first_name, ' ', u.last_name)) AS actor, u.role AS actor_role, v.code
       FROM ledger l
       LEFT JOIN users u ON u.id = l.actor_id
       LEFT JOIN vouchers v ON v.id = l.voucher_id
      ORDER BY l.id DESC LIMIT ?`,
    [limit],
  );
}

module.exports = {
  poolNumbers,
  todayStats,
  createOrder,
  markOrderPaid,
  markOrderStatus,
  refundOrder,
  claimFree,
  voucherForDevice,
  cancelFree,
  redeem,
  adjust,
  openFreeVouchers,
  recentActivity,
  FREE_CODE_LEN,
  PICKUP_CODE_LEN,
};
