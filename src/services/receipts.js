/* -----------------------------------------------------------------------
  RECEIPTS
  ------------------------------------------------------------------------ */
// Every paid order has a receipt number (R-1001, R-1002...). Cash buyers can
// have theirs emailed; online buyers get Stripe's receipt, and Stripe's
// receipt number is saved on ours so either can be looked up.
//
// Gifted patties are followed through to the free patty they became: each
// free code is linked to one gifted patty (oldest first, see pool.js).
const config = require('../config');
const { query } = require('../db');
const { maskEmail } = require('../lib/util');
const { FULL_NAME_SQL } = require('./accounts');
const email = require('./email');
const stock = require('./stock');

const receiptNo = (n) => (n ? `R-${n}` : null);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/* ---------- FORMATTING ---------- */
const money = (cents) => new Intl.NumberFormat('en-CA', { style: 'currency', currency: config.currency.toUpperCase() }).format(cents / 100);

const when = (d, opts = { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: config.timezone, ...opts }).format(new Date(d)).replace(/\./g, '');

// 1st, 2nd, 3rd...
function ordinal(n) {
  const tail = n % 100 >= 11 && n % 100 <= 13 ? 'th' : { 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th';
  return `${n}${tail}`;
}

// What the order bought, one line each, with its price. who = 'you' on
// the customer's copy, 'the buyer' for staff.
function lines(order, drinks, who = 'you') {
  const out = [];
  if (order.self_qty) out.push({ label: `${plural(order.self_qty, 'patty', 'patties')} for ${who}`, cents: order.self_qty * order.price_cents });
  if (order.gift_qty) out.push({ label: `${plural(order.gift_qty, 'patty', 'patties')} for the pool`, cents: order.gift_qty * order.price_cents });
  for (const d of drinks) out.push({ label: `${d.qty} ${d.name}${d.freeQty ? ` (${d.freeQty} free)` : ''}`, cents: d.qty * d.priceCents });
  // The offer, as its own line: what was given free stays on the receipt.
  const cases = order.offer_kind === 'case' && order.offer_times ? ` (${plural(order.offer_times, 'case', 'cases')})` : '';
  if (order.discount_cents) out.push({ label: `offer: ${order.offer_name}${cases}`, cents: -order.discount_cents, offer: true });
  // A tap payment confirmed with a different amount: the gap, so the
  // lines still add up to what was paid.
  if (order.tap_diff_cents) out.push({ label: `card paid ${order.tap_diff_cents < 0 ? 'less' : 'more'} than the sale`, cents: order.tap_diff_cents, diff: true });
  return out;
}

// "1 for the buyer · 2 for the pool · 1 Coca-Cola Zero" for the list.
function summary(order, drinks) {
  const parts = [];
  if (order.self_qty) parts.push(`${order.self_qty} for the buyer`);
  if (order.gift_qty) parts.push(`${order.gift_qty} for the pool`);
  for (const d of drinks) parts.push(`${d.qty} ${d.name}`);
  if (order.offer_name) parts.push(`offer: ${order.offer_name}`);
  return parts.join(' · ') || 'nothing';
}

/* ---------- EMAILS ---------- */
// The cash customer's receipt. Returns { sent } and notes when it went.
async function sendCashReceipt(orderId) {
  const [order] = await query(
    `SELECT o.*, u.first_name AS cashier FROM orders o LEFT JOIN users u ON u.id = o.recorded_by WHERE o.id = ?`,
    [orderId],
  );
  if (!order || !order.email || !order.receipt_no) return { sent: false };
  const drinks = await stock.orderDrinks(orderId);
  const rows = lines(order, drinks).map((l) => [l.label, money(l.cents)]);
  const intro = order.gift_qty
    ? `here's your receipt. and thank you for the ${order.gift_qty === 1 ? 'patty' : 'patties'} you gifted: ${order.gift_qty === 1 ? "it's" : "they're"} waiting, warm, for the next person who needs one.`
    : "here's your receipt.";
  const r = await email.send({
    to: order.email,
    subject: `Your Patty Pay receipt ${receiptNo(order.receipt_no)}`,
    devLog: true,
    heading: 'thanks for stopping by.',
    paragraphs: [email.esc(intro)],
    block: email.receiptBlock({
      title: `receipt ${receiptNo(order.receipt_no)}`,
      when: when(order.paid_at),
      lines: [
        ...rows,
        ['total', money(order.amount_cents)],
        ...(order.cash_cents !== null && order.cash_cents !== undefined
          ? [['cash received', money(order.cash_cents)], ['change given', money(order.cash_cents - order.amount_cents)]]
          : []),
      ],
      meta: [`paid in cash at the booth${order.cashier ? ` · served by ${order.cashier}` : ''}`, 'pattypay.ca'],
    }),
    footer: ["you got this because you asked for a receipt at the booth. we don't use your email for anything else."],
  });
  if (r.sent) await query('UPDATE orders SET receipt_sent_at = NOW() WHERE id = ?', [orderId]);
  return r;
}

// A free patty given at the counter from the register ("email and redeem"):
// the code is already used, so this email is their record of it.
function sendFreeCode(voucher) {
  return email.send({
    to: voucher.email,
    subject: 'Your free patty from Patty Pay',
    devLog: true,
    heading: 'a stranger paid for your patty.',
    paragraphs: ['it was handed to you at the patty pay counter. this email is your record of it: there is nothing more to do.'],
    block: email.codeBlock({ code: voucher.code, note: 'given at the counter · already used' }),
    footer: ["you got this because you asked for a free patty at the booth. we don't use your email for anything else."],
  });
}

/* ---------- RECEIPTS-TAB ---------- */
// paid, refunded, or for a tap sale not paid: waiting or cancelled.
const shownStatus = (o) => (o.status === 'pending' ? 'waiting' : o.status === 'expired' || o.status === 'failed' ? 'cancelled' : o.status);

// How many of an order's gifted patties are given out, held by an open
// free code, still waiting in the pool, or taken back by a refund.
function giftCounts(row) {
  const given = Number(row.gifts_given);
  const held = Number(row.gifts_held);
  const rest = Math.max(0, row.gift_qty - given - held);
  if (row.status !== 'paid' && row.status !== 'refunded') return { given: 0, held: 0, waiting: 0, takenBack: 0 }; // not paid
  return row.status === 'refunded' ? { given, held, waiting: 0, takenBack: rest } : { given, held, waiting: rest, takenBack: 0 };
}

const GIFT_SQL = `
  (SELECT COUNT(*) FROM vouchers v WHERE v.gift_order_id = o.id AND v.status = 'redeemed') AS gifts_given,
  (SELECT COUNT(*) FROM vouchers v WHERE v.gift_order_id = o.id AND v.status = 'pending' AND v.expires_at > NOW()) AS gifts_held`;

// The last 50 receipts, or the ones matching a search: R-1044, 1044,
// Stripe's receipt number, a payment id (pi_...) or a pickup code. Tap to
// pay sales get their number before they're paid, so those show while
// waiting and once cancelled too: the numbers never skip.
async function list(search = '') {
  const q = String(search).trim().slice(0, 60);
  let where = "o.receipt_no IS NOT NULL AND (o.status IN ('paid', 'refunded') OR o.channel = 'tap')";
  const args = [];
  if (q) {
    const n = /^r?[-\s]?(\d{1,9})$/i.exec(q);
    where += ` AND (o.receipt_no = ? OR o.stripe_receipt_no LIKE ? OR o.stripe_payment_intent = ?
                    OR o.id IN (SELECT order_id FROM vouchers WHERE kind = 'pickup' AND code = ?))`;
    args.push(n ? Number(n[1]) : -1, `%${q.replace(/[%_\\]/g, '')}%`, q, q.toUpperCase());
  }
  const rows = await query(
    `SELECT o.id, o.receipt_no, o.channel, o.status, o.self_qty, o.gift_qty, o.price_cents, o.amount_cents, o.tap_diff_cents, o.split_cash_cents,
            COALESCE(o.paid_at, o.created_at) AS paid_at,
            ${FULL_NAME_SQL('u')} AS cashier, ${GIFT_SQL}
       FROM orders o LEFT JOIN users u ON u.id = o.recorded_by
      WHERE ${where}
      ORDER BY o.receipt_no DESC LIMIT 50`,
    args,
  );
  const out = [];
  for (const r of rows) {
    out.push({
      receipt: receiptNo(r.receipt_no),
      no: r.receipt_no,
      paidAt: r.paid_at,
      channel: r.channel,
      cashier: r.cashier || null,
      status: shownStatus(r),
      what: summary(r, await stock.orderDrinks(r.id)),
      amountCents: r.amount_cents,
      tapDiffCents: r.tap_diff_cents || 0,
      splitCashCents: r.split_cash_cents || 0,
      giftQty: r.gift_qty,
      gifts: giftCounts(r),
    });
  }
  return out;
}

// One receipt in full, with where each gifted patty went. Emails are
// masked: staff never see a customer's full email here.
async function detail(no, { refreshStripe } = {}) {
  let [o] = await query(
    `SELECT o.*, ${FULL_NAME_SQL('u')} AS cashier, ${GIFT_SQL}
       FROM orders o LEFT JOIN users u ON u.id = o.recorded_by
      WHERE o.receipt_no = ?`,
    [no],
  );
  if (!o) return null;
  // Stripe gives its receipt number a moment after the payment: fetch it
  // the first time someone opens the receipt, if the webhook didn't get it.
  if (refreshStripe && o.channel !== 'cash' && o.stripe_payment_intent && !o.stripe_receipt_no) {
    await refreshStripe(o.id, o.stripe_payment_intent).catch(() => {});
    [o] = await query(`SELECT o.*, ${FULL_NAME_SQL('u')} AS cashier, ${GIFT_SQL} FROM orders o LEFT JOIN users u ON u.id = o.recorded_by WHERE o.id = ?`, [o.id]);
  }

  const drinks = await stock.orderDrinks(o.id);
  const [pickup] = await query(
    `SELECT v.code, v.qty, v.status, v.closed_at, v.expires_at, ${FULL_NAME_SQL('u')} AS by_name
       FROM vouchers v LEFT JOIN users u ON u.id = v.redeemed_by
      WHERE v.order_id = ? AND v.kind = 'pickup' ORDER BY v.id DESC LIMIT 1`,
    [o.id],
  );
  const linked = await query(
    `SELECT v.code, v.status, v.email, v.created_at, v.closed_at, v.expires_at,
            ${FULL_NAME_SQL('r')} AS redeemed_by, ${FULL_NAME_SQL('s')} AS sent_by
       FROM vouchers v
       LEFT JOIN users r ON r.id = v.redeemed_by
       LEFT JOIN users s ON s.id = v.issued_by
      WHERE v.gift_order_id = ? AND (v.status = 'redeemed' OR (v.status = 'pending' AND v.expires_at > NOW()))
      ORDER BY v.status = 'pending', COALESCE(v.closed_at, v.created_at), v.id`,
    [o.id],
  );

  // One entry per gifted patty: given out, then held, then the rest.
  const gifts = linked.map((v, i) => ({
    n: ordinal(i + 1),
    state: v.status === 'redeemed' ? 'given' : 'held',
    code: v.code,
    email: maskEmail(v.email),
    at: v.status === 'redeemed' ? v.closed_at : v.created_at,
    until: v.expires_at,
    by: v.redeemed_by || null,
    sentBy: v.sent_by || null,
  }));
  for (let i = gifts.length; i < o.gift_qty; i++) gifts.push({ n: ordinal(i + 1), state: o.status === 'refunded' ? 'taken back' : 'waiting' });

  return {
    receipt: receiptNo(o.receipt_no),
    no: o.receipt_no,
    status: shownStatus(o),
    channel: o.channel,
    paidAt: o.paid_at || o.created_at,
    tapMatch: o.tap_match || null,
    refundedAt: o.refunded_at,
    cashier: o.cashier || null,
    lines: lines(o, drinks, 'the buyer'),
    amountCents: o.amount_cents,
    // Split purchase: what the card paid and what was paid in cash, and who
    // marked it, if it was confirmed by hand on "tap payments to check".
    split: o.split_cash_cents
      ? {
          cashCents: o.split_cash_cents,
          cardCents: o.amount_cents - o.split_cash_cents,
          note: o.tap_match === 'split' ? o.tap_diff_note || null : null,
          at: o.tap_match === 'split' ? o.tap_confirmed_at : null,
          by: o.tap_match === 'split' ? (await query(`SELECT ${FULL_NAME_SQL('u')} AS n FROM users u WHERE u.id = ?`, [o.tap_confirmed_by]))[0]?.n || null : null,
        }
      : null,
    tapDiff: o.tap_diff_cents
      ? { cents: o.tap_diff_cents, note: o.tap_diff_note || null, at: o.tap_confirmed_at, by: (await query(`SELECT ${FULL_NAME_SQL('u')} AS n FROM users u WHERE u.id = ?`, [o.tap_confirmed_by]))[0]?.n || null }
      : null,
    cashCents: o.cash_cents ?? null,
    changeCents: o.cash_cents === null || o.cash_cents === undefined ? null : o.cash_cents - o.amount_cents,
    email: maskEmail(o.email),
    receiptSentAt: o.receipt_sent_at,
    stripe: o.channel !== 'cash' ? { receiptNo: o.stripe_receipt_no, url: o.stripe_receipt_url, paymentId: o.stripe_payment_intent } : null,
    pickup: pickup ? { code: pickup.code, status: pickup.status, at: pickup.closed_at, until: pickup.expires_at, by: pickup.by_name || null } : null,
    gifts,
    giftCounts: giftCounts(o),
  };
}

module.exports = { receiptNo, lines, summary, money, sendCashReceipt, sendFreeCode, list, detail };
