/* -----------------------------------------------------------------------
  STRIPE
  ------------------------------------------------------------------------ */
// Stripe Checkout: card details are typed on Stripe's own page and never
// reach this server. A restricted key needs "Checkout Sessions: write",
// plus "PaymentIntents: read" and "Charges: read" so Stripe's receipt
// number can be saved on our receipt, and "Balance transactions: read"
// for the real card fee on each sale.
const Stripe = require('stripe');
const config = require('../config');
const { query } = require('../db');
const { HttpError } = require('../lib/util');
const { getSettings } = require('../lib/settings');
const { markOrderPaid, markOrderStatus, refundOrder } = require('./pool');
const { orderDrinks } = require('./stock');
const tap = require('./tap');

const stripe = config.stripeSecretKey ? new Stripe(config.stripeSecretKey, { maxNetworkRetries: 2, timeout: 15000 }) : null;

// 'live' | 'test' | 'demo' | null (not available)
function paymentMode() {
  if (stripe) return config.stripeSecretKey.includes('_live_') ? 'live' : 'test';
  if (config.allowDemoPayments) return 'demo';
  return null;
}

/* ---------- CHECKOUT ---------- */
// Online orders get a pickup code after paying. Scan to pay orders
// (channel 'booth') are handed over at the counter, so their wording and
// the page Stripe sends them back to are different.
async function createCheckout(order) {
  if (!stripe) throw new HttpError(503, 'Card payments are not set up yet.');
  const booth = order.channel === 'booth';
  const item = (name, description, qty, unitAmount = order.price_cents) => ({
    quantity: qty,
    price_data: { currency: config.currency, unit_amount: unitAmount, product_data: { name, description } },
  });
  const forYou = booth ? 'Handed over at the counter once you have paid.' : 'Pick it up at the booth with the code you get after paying.';
  // An offer shows on Stripe's page too, so its receipt matches ours: a
  // patty price as its own line, free drinks at $0.00.
  const lineItems = [];
  let selfLeft = order.self_qty;
  if (order.offer_kind === 'price' && order.offer_times > 0) {
    const n = order.offer_times * order.offer_patties;
    lineItems.push(item(`${order.offer_patties} patties for you (${order.offer_name})`, forYou, order.offer_times, order.offer_price_cents));
    selfLeft -= n;
  }
  if (selfLeft > 0) lineItems.push(item('Patty for you', forYou, selfLeft));
  if (order.gift_qty > 0) lineItems.push(item('Gifted patty', 'Goes into the community pool for a stranger.', order.gift_qty));
  const pickupNote = booth ? forYou : 'Picked up at the booth with your code.';
  for (const d of await orderDrinks(order.id)) {
    // A case deal: each whole case as its own line, at the case price.
    if (d.caseQty > 0) lineItems.push(item(`${d.name}, case of ${d.caseSize} (${order.offer_name})`, pickupNote, d.caseQty, d.casePriceCents));
    const loose = d.qty - d.freeQty - d.caseQty * (d.caseSize || 0);
    if (loose > 0) lineItems.push(item(d.name, pickupNote, loose, d.priceCents));
    if (d.freeQty > 0) lineItems.push(item(`${d.name} (free with ${order.offer_name})`, pickupNote, d.freeQty, 0));
  }
  // Split purchase: Stripe's page is for the card part only, one line.
  if (order.split_cash_cents) {
    const cash = (order.split_cash_cents / 100).toFixed(2);
    lineItems.length = 0;
    lineItems.push(item('Card part of your order', `The rest ($${cash}) was paid in cash. ${forYou}`, 1, order.amount_cents - order.split_cash_cents));
  }
  const back = booth ? `${config.publicOrigin}/paid?o=${order.id}` : null;
  const session = await stripe.checkout.sessions.create(
    {
      mode: 'payment',
      line_items: lineItems,
      client_reference_id: order.id,
      metadata: { order_id: order.id, channel: order.channel },
      payment_intent_data: { metadata: { order_id: order.id } },
      success_url: back || `${config.publicOrigin}/thanks?o=${order.id}`,
      cancel_url: back ? `${back}&back=1` : `${config.publicOrigin}/?order=cancelled`,
      // Stripe's shortest allowed. Scan to pay closes its page itself after
      // 5 minutes (see closeBoothCheckout).
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
    },
    { idempotencyKey: `order-${order.id}` },
  );
  await query('UPDATE orders SET stripe_session_id = ?, checkout_url = ? WHERE id = ?', [session.id, booth ? session.url : null, order.id]);
  return session.url;
}

/* ---------- SCAN-TO-PAY ---------- */
// Closes a scan to pay sale's Stripe page so it can't be paid any more.
// Returns 'closed', or 'paid' when the customer paid just before: then the
// payment is applied now, from Stripe's own answer, instead of waiting
// for the webhook.
async function closeBoothCheckout(order) {
  if (!stripe || !order.stripe_session_id) return 'closed';
  try {
    await stripe.checkout.sessions.expire(order.stripe_session_id);
    return 'closed';
  } catch (err) {
    const session = await stripe.checkout.sessions.retrieve(order.stripe_session_id);
    if (session.status === 'expired') return 'closed';
    if (session.status === 'complete') {
      if (session.payment_status === 'paid') await applyPaidSession(session);
      return 'paid';
    }
    throw err;
  }
}

// The register asks every 2 seconds. Normally the webhook marks the sale
// paid; this also asks Stripe directly (at most every 5 seconds a sale),
// so a slow or missing webhook never leaves the cashier waiting.
const lastLook = new Map();
async function checkBoothCheckout(order) {
  if (!stripe || !order.stripe_session_id) return;
  const now = Date.now();
  if (now - (lastLook.get(order.id) || 0) < 5000) return;
  lastLook.set(order.id, now);
  if (lastLook.size > 500) lastLook.clear();
  const session = await stripe.checkout.sessions.retrieve(order.stripe_session_id);
  if (session.status === 'complete' && session.payment_status === 'paid') await applyPaidSession(session);
}

/* ---------- TAP-TO-PAY ---------- */
// While a tap sale waits, the register asks here (at most every 8 seconds
// in all): recent payments are read from Stripe and matched, so a slow or
// missing webhook never leaves the cashier waiting.
let lastTapLook = 0;
async function checkTapPayments(since) {
  if (!stripe) return;
  const now = Date.now();
  if (now - lastTapLook < 8000) return;
  lastTapLook = now;
  const list = await stripe.paymentIntents.list({
    created: { gte: Math.floor(new Date(since).getTime() / 1000) - 60 },
    limit: 20,
    expand: ['data.latest_charge'],
  });
  for (const pi of list.data) if (pi.status === 'succeeded') await tap.handlePayment(pi);
}

/* ---------- STRIPE-RECEIPT ---------- */
// Saves Stripe's receipt number and link on our receipt. Stripe numbers a
// receipt once it emails it, which can be a moment after the payment, so
// this runs again from the charge.updated event and when the receipt is
// opened on the dashboard.
async function saveStripeReceipt(orderId, paymentIntentId) {
  if (!stripe || !paymentIntentId) return;
  const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] });
  const charge = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
  if (charge) await saveFromCharge(charge, orderId);
}

function saveFromCharge(charge, orderId) {
  if (!charge.receipt_number && !charge.receipt_url) return null;
  return query(
    `UPDATE orders SET stripe_receipt_no = COALESCE(?, stripe_receipt_no), stripe_receipt_url = COALESCE(?, stripe_receipt_url),
                       email = COALESCE(email, ?)
      WHERE ${orderId ? 'id' : 'stripe_payment_intent'} = ?`,
    [charge.receipt_number || null, charge.receipt_url || null, charge.receipt_email || charge.billing_details?.email || null, orderId || charge.payment_intent],
  );
}

/* ---------- CARD-FEES ---------- */
// Stripe's real fee on each card sale, from the charge's balance
// transaction. Needs "Balance transactions: Read" on a restricted key.
// Runs in the background when the money numbers are opened (at most every
// 20 seconds), for recent card sales that don't have their fee yet. Gives
// up on a sale after 5 tries (Stripe can take a moment to settle a fee).
const fees = { last: 0, problem: null, running: null };
async function fillFees() {
  if (!stripe) return;
  if (fees.running) return fees.running;
  if (Date.now() - fees.last < 20000) return;
  fees.last = Date.now();
  fees.running = (async () => {
    const rows = await query(
      `SELECT id, stripe_payment_intent FROM orders
        WHERE status IN ('paid', 'refunded') AND stripe_payment_intent IS NOT NULL AND fee_cents IS NULL
          AND fee_tries < 5 AND paid_at > UTC_TIMESTAMP() - INTERVAL 45 DAY
        ORDER BY paid_at DESC LIMIT 25`,
    );
    for (const o of rows) {
      try {
        const pi = await stripe.paymentIntents.retrieve(o.stripe_payment_intent, { expand: ['latest_charge.balance_transaction'] });
        const bt = pi.latest_charge && pi.latest_charge.balance_transaction;
        if (bt && typeof bt === 'object') {
          await query('UPDATE orders SET fee_cents = ? WHERE id = ?', [bt.fee, o.id]);
          fees.problem = null;
        } else {
          await query('UPDATE orders SET fee_tries = fee_tries + 1 WHERE id = ?', [o.id]);
        }
      } catch (err) {
        if (err.type === 'StripePermissionError' || err.statusCode === 403) {
          fees.problem = 'permission';
          return;
        }
        await query('UPDATE orders SET fee_tries = fee_tries + 1 WHERE id = ?', [o.id]);
      }
    }
  })().finally(() => {
    fees.running = null;
  });
  return fees.running;
}
const feeProblem = () => fees.problem;

/* ---------- WEBHOOK ---------- */
const orderById = async (id) => (id ? (await query('SELECT * FROM orders WHERE id = ?', [id]))[0] : null);
const orderByPi = async (pi) => (pi ? (await query('SELECT * FROM orders WHERE stripe_payment_intent = ?', [pi]))[0] : null);

// Express handler, mounted with express.raw() so the signature is checked
// against the exact bytes Stripe sent.
async function webhook(req, res) {
  if (!stripe || !config.stripeWebhookSecret) return res.status(503).send('webhook not configured');
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.get('stripe-signature') || '', config.stripeWebhookSecret, 300);
  } catch {
    return res.status(400).send('bad signature');
  }

  // Each event is handled once.
  const r = await query('INSERT IGNORE INTO stripe_events (id, type) VALUES (?, ?)', [event.id, event.type]);
  if (!r.affectedRows) return res.json({ received: true, duplicate: true });

  try {
    await handle(event);
    res.json({ received: true });
  } catch (err) {
    console.error('stripe webhook failed', event.type, event.id, err);
    // Forget it so Stripe's automatic retry is processed again.
    await query('DELETE FROM stripe_events WHERE id = ?', [event.id]).catch(() => {});
    res.status(500).send('error');
  }
}

// A paid Checkout session, from the webhook or from asking Stripe. Safe to
// run twice: markOrderPaid only applies an order once.
async function applyPaidSession(obj) {
  const order = await orderById(obj.metadata?.order_id || obj.client_reference_id);
  if (!order) return console.warn('paid session for unknown order', obj.id);
  if (order.status === 'paid' || order.status === 'refunded') return; // done already
  const expected = order.amount_cents - (order.split_cash_cents || 0);
  if (obj.amount_total !== expected || obj.currency !== config.currency) {
    // Never trust a mismatch: leave it for the owner to check in Stripe.
    await query("INSERT INTO ledger (type, order_id, note) VALUES ('note', ?, ?)", [
      order.id,
      `Amount mismatch: Stripe ${obj.amount_total} ${obj.currency}, expected ${expected} ${config.currency}. Not applied.`,
    ]);
    return;
  }
  const s = await getSettings();
  await markOrderPaid(order.id, { paymentIntent: obj.payment_intent, pickupDays: s.pickupDays });
  const buyer = obj.customer_details?.email;
  if (buyer) await query('UPDATE orders SET email = COALESCE(email, ?) WHERE id = ?', [String(buyer).toLowerCase().slice(0, 254), order.id]);
  // Not needed for the sale to count: it runs after the reply, so a slow
  // call or a missing key permission never holds up the webhook.
  setImmediate(() => saveStripeReceipt(order.id, obj.payment_intent).catch((err) => console.warn('stripe receipt not saved yet:', err.message)));
}

async function handle(event) {
  const obj = event.data.object;
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      if (obj.payment_status !== 'paid') return; // some methods finish later
      await applyPaidSession(obj);
      return;
    }
    case 'payment_intent.succeeded': {
      // Tap to pay from Stripe's phone app. The charge is fetched for the
      // card's brand and last 4 digits, shown if it needs checking.
      let pi = obj;
      if (stripe && pi.latest_charge && typeof pi.latest_charge === 'string') {
        pi = await stripe.paymentIntents.retrieve(pi.id, { expand: ['latest_charge'] }).catch(() => obj);
      }
      await tap.handlePayment(pi);
      if (pi.latest_charge && typeof pi.latest_charge === 'object') await saveFromCharge(pi.latest_charge);
      return;
    }
    case 'charge.succeeded':
    case 'charge.updated': {
      if (obj.payment_intent) await saveFromCharge(obj);
      return;
    }
    case 'checkout.session.async_payment_failed': {
      if (obj.metadata?.order_id) await markOrderStatus(obj.metadata.order_id, 'failed');
      return;
    }
    case 'checkout.session.expired': {
      if (obj.metadata?.order_id) await markOrderStatus(obj.metadata.order_id, 'expired');
      return;
    }
    case 'charge.refunded': {
      const order = await orderByPi(obj.payment_intent);
      if (!order) return;
      await refundOrder(order.id, { full: obj.amount_refunded >= obj.amount, note: 'Refunded in Stripe' });
      return;
    }
    case 'charge.dispute.created': {
      const order = await orderByPi(obj.payment_intent);
      if (!order) return;
      await refundOrder(order.id, { full: true, note: 'Disputed in Stripe' });
      return;
    }
    default:
  }
}

// Stripe's receipt number for a payment, or null if it hasn't given one.
async function receiptNoOf(paymentIntentId) {
  if (!stripe) return null;
  const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] });
  const charge = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
  return (charge && charge.receipt_number) || null;
}

module.exports = { receiptNoOf, paymentMode, createCheckout, closeBoothCheckout, checkBoothCheckout, checkTapPayments, webhook, saveStripeReceipt, fillFees, feeProblem };
