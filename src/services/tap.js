/* -----------------------------------------------------------------------
  TAP-TO-PAY
  ------------------------------------------------------------------------ */
// Tap to pay at the booth: the cashier starts the sale on the register
// (it gets its receipt number straight away), then takes the card in
// Stripe's own phone app with that number in the note. When Stripe reports
// the payment, it's matched to the sale:
//   1. the note holds the receipt number and the amount is the same, or
//   2. no note or a typo: the only waiting tap sale with exactly that
//      amount, started in the 15 minutes before the payment.
// Anything else is kept in tap_payments for the owner or an admin to link
// or set aside, so no payment is ever lost track of. A different amount
// never matches by itself: the owner or an admin can "confirm anyway",
// which puts the payment on the sale and records the difference.
const config = require('../config');
const { query } = require('../db');
const { HttpError } = require('../lib/util');
const { markOrderPaid } = require('./pool');
const stock = require('./stock');
const receipts = require('./receipts');

const MATCH_MINUTES = 15;
const TAP_TYPES = ['card_present', 'interac_present'];

// The receipt number in a payment's note: Stripe's app may keep the note
// as the description or as a metadata value, so both are read.
function noteOf(pi) {
  const parts = [pi.description, ...Object.values(pi.metadata || {})].filter((v) => typeof v === 'string' && v.trim());
  return parts.join(' · ').slice(0, 255) || null;
}
// "R-1160", "R1160" or just "1160" (cashiers often leave the R out).
function receiptIn(note) {
  const m = /\bR\s*-?\s*(\d{4,9})\b/i.exec(note || '') || /\b(\d{4,9})\b/.exec(note || '');
  return m ? Number(m[1]) : null;
}

// "Visa •• 4242" or "Interac •• 0071", when Stripe sent the charge along.
function cardOf(pi) {
  const ch = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
  const d = ch && ch.payment_method_details;
  const c = d && (d.card_present || d.interac_present);
  if (!c) return null;
  const brand = d.interac_present ? 'Interac' : String(c.brand || 'card').replace(/^\w/, (x) => x.toUpperCase());
  return c.last4 ? `${brand} •• ${c.last4}` : brand;
}

const isTap = (pi) => (pi.payment_method_types || []).some((t) => TAP_TYPES.includes(t));

// What the card pays: the whole sale, or what's left after the cash part
// of a split purchase.
const cardPart = (o) => o.amount_cents - (o.split_cash_cents || 0);

// Finds the sale a tap payment belongs to, or null.
async function findSale(pi, note) {
  const amount = pi.amount_received || pi.amount;
  const no = receiptIn(note);
  if (no) {
    const [o] = await query(`SELECT * FROM orders WHERE channel = 'tap' AND status = 'pending' AND receipt_no = ?`, [no]);
    if (o && cardPart(o) === amount) return { order: o, how: 'note' };
  }
  const paidAt = new Date((pi.created || Date.now() / 1000) * 1000);
  const rows = await query(
    `SELECT * FROM orders WHERE channel = 'tap' AND status = 'pending' AND amount_cents - COALESCE(split_cash_cents, 0) = ?
        AND created_at BETWEEN ? - INTERVAL ? MINUTE AND ? + INTERVAL 1 MINUTE`,
    [amount, paidAt, MATCH_MINUTES, paidAt],
  );
  return rows.length === 1 ? { order: rows[0], how: 'amount' } : null;
}

// A succeeded PaymentIntent, from the webhook or from asking Stripe.
// Returns 'matched', 'kept' (for the owner to check) or 'skipped' (not a
// tap payment, or seen before). Safe to run twice.
async function handlePayment(pi) {
  if (pi.status && pi.status !== 'succeeded') return 'skipped';
  if (pi.metadata && pi.metadata.order_id) return 'skipped'; // online or scan to pay: it names its sale
  if (!isTap(pi)) return 'skipped';
  if (pi.currency && pi.currency !== config.currency) return 'skipped';
  const [known] = await query('SELECT id FROM orders WHERE stripe_payment_intent = ?', [pi.id]);
  if (known) return 'skipped';
  const [seen] = await query('SELECT payment_intent FROM tap_payments WHERE payment_intent = ?', [pi.id]);
  if (seen) return 'skipped';

  const note = noteOf(pi);
  const found = await findSale(pi, note);
  if (found) {
    await markOrderPaid(found.order.id, { paymentIntent: pi.id, paidAt: new Date((pi.created || Date.now() / 1000) * 1000) });
    await query('UPDATE orders SET tap_match = ? WHERE id = ?', [found.how, found.order.id]);
    return 'matched';
  }
  await query(
    `INSERT IGNORE INTO tap_payments (payment_intent, amount_cents, currency, note, card, paid_at) VALUES (?, ?, ?, ?, ?, ?)`,
    [pi.id, pi.amount_received || pi.amount, pi.currency || config.currency, note, cardOf(pi), new Date((pi.created || Date.now() / 1000) * 1000)],
  );
  return 'kept';
}

/* ---------- TAP-PAYMENTS-TO-CHECK ---------- */

// Open payments, each with the sales it could belong to: the unpaid tap
// sale its note names (any amount, any time), then unpaid tap sales from
// an hour either side, same amount first, then the closest in time.
async function toCheck() {
  const open = await query(`SELECT * FROM tap_payments WHERE status = 'open' ORDER BY paid_at DESC LIMIT 50`);
  const out = [];
  for (const p of open) {
    const no = receiptIn(p.note);
    const sales = await query(
      `SELECT o.id, o.receipt_no, o.status, o.amount_cents, o.split_cash_cents, o.self_qty, o.gift_qty, o.created_at,
              TRIM(CONCAT(u.first_name, ' ', u.last_name)) AS cashier
         FROM orders o LEFT JOIN users u ON u.id = o.recorded_by
        WHERE o.channel = 'tap' AND o.status IN ('pending', 'expired')
          AND (o.receipt_no = ? OR o.created_at BETWEEN ? - INTERVAL 60 MINUTE AND ? + INTERVAL 5 MINUTE)
        ORDER BY o.receipt_no = ? DESC, o.amount_cents - COALESCE(o.split_cash_cents, 0) = ? DESC, ABS(TIMESTAMPDIFF(SECOND, o.created_at, ?)) LIMIT 10`,
      [no || 0, p.paid_at, p.paid_at, no || 0, p.amount_cents, p.paid_at],
    );
    const list = [];
    for (const s of sales) {
      const drinks = await stock.orderDrinks(s.id);
      list.push({
        id: s.id,
        receiptNo: s.receipt_no,
        status: s.status === 'pending' ? 'waiting' : 'cancelled',
        at: s.created_at,
        cashier: s.cashier || null,
        amountCents: s.amount_cents,
        cardCents: cardPart(s),
        splitCashCents: s.split_cash_cents || 0,
        what: receipts.summary(s, drinks),
        selfQty: s.self_qty,
        giftQty: s.gift_qty,
        drinks: drinks.map((x) => ({ name: x.name, qty: x.qty })),
        named: !!no && s.receipt_no === no,
      });
    }
    out.push({
      id: p.payment_intent,
      amountCents: p.amount_cents,
      paidAt: p.paid_at,
      card: p.card,
      note: p.note,
      noteNames: no,
      stripeReceiptNo: p.stripe_receipt_no || null,
      sales: list,
    });
  }
  return out;
}

// Stripe's receipt number for the list, saved once known.
async function saveReceiptNo(paymentIntent, receiptNo) {
  if (receiptNo) await query('UPDATE tap_payments SET stripe_receipt_no = ? WHERE payment_intent = ?', [String(receiptNo).slice(0, 40), paymentIntent]);
}

// The owner or an admin puts a payment on a sale; a cancelled sale is
// brought back as paid (its gifts go into the pool and its patties and
// drinks come off stock). Different amounts need anyway: true ("confirm
// anyway"): the sale's total becomes what Stripe took, and the difference
// and the reason are kept for the receipt. restCash: the card paid less
// because the rest was paid in cash (a split purchase): the total stays.
async function link(paymentIntent, orderId, actorId, { anyway = false, why = '', restCash = false } = {}) {
  const [p] = await query(`SELECT * FROM tap_payments WHERE payment_intent = ? AND status = 'open'`, [paymentIntent]);
  if (!p) throw new HttpError(404, 'That payment has been checked already.');
  const [o] = await query(`SELECT * FROM orders WHERE id = ? AND channel = 'tap' AND status IN ('pending', 'expired')`, [orderId]);
  if (!o) throw new HttpError(409, 'That sale is already paid or isn\'t a tap sale.');
  const diff = p.amount_cents - cardPart(o);
  if (diff && !anyway) throw new HttpError(409, 'The amounts are different: use confirm anyway if this is the sale.');
  const split = diff < 0 && restCash;
  if (split) {
    const r = await query(
      `UPDATE orders SET split_cash_cents = COALESCE(split_cash_cents, 0) + ?, tap_diff_note = ?, tap_confirmed_by = ?, tap_confirmed_at = NOW()
        WHERE id = ? AND status IN ('pending', 'expired')`,
      [-diff, String(why || '').trim().slice(0, 160) || null, actorId, o.id],
    );
    if (!r.affectedRows) throw new HttpError(409, 'That sale is already paid.');
  } else if (diff) {
    const r = await query(
      `UPDATE orders SET amount_cents = ?, tap_diff_cents = ?, tap_diff_note = ?, tap_confirmed_by = ?, tap_confirmed_at = NOW()
        WHERE id = ? AND status IN ('pending', 'expired')`,
      [p.amount_cents, diff, String(why || '').trim().slice(0, 160) || null, actorId, o.id],
    );
    if (!r.affectedRows) throw new HttpError(409, 'That sale is already paid.');
  }
  // Dated when the customer paid, not when it was linked.
  await markOrderPaid(o.id, { paymentIntent, actorId: o.recorded_by, paidAt: p.paid_at });
  await query('UPDATE orders SET tap_match = ? WHERE id = ?', [split ? 'split' : diff ? 'confirmed' : 'manual', o.id]);
  await query(`UPDATE tap_payments SET status = 'linked', order_id = ?, decided_by = ?, decided_at = NOW() WHERE payment_intent = ?`, [o.id, actorId, paymentIntent]);
  const dollars = (c) => (c / 100).toFixed(2);
  const note = split
    ? `${paymentIntent} · split: card ${dollars(p.amount_cents)}, rest ${dollars(-diff)} in cash`
    : diff
      ? `${paymentIntent} · confirmed anyway: card ${dollars(p.amount_cents)}, sale ${dollars(cardPart(o))}`
      : paymentIntent;
  await query("INSERT INTO ledger (type, order_id, actor_id, note) VALUES ('taplink', ?, ?, ?)", [o.id, actorId, note.slice(0, 250)]);
  return { receiptNo: o.receipt_no, diffCents: split ? 0 : diff, splitCashCents: split ? -diff : 0 };
}

async function ignore(paymentIntent, actorId) {
  const r = await query(`UPDATE tap_payments SET status = 'ignored', decided_by = ?, decided_at = NOW() WHERE payment_intent = ? AND status = 'open'`, [actorId, paymentIntent]);
  if (!r.affectedRows) throw new HttpError(404, 'That payment has been checked already.');
}

const openCount = async () => (await query(`SELECT COUNT(*) AS n FROM tap_payments WHERE status = 'open'`))[0].n;

module.exports = { handlePayment, toCheck, saveReceiptNo, link, ignore, openCount, receiptIn, cardPart, MATCH_MINUTES };
