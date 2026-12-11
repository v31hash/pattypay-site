// End-to-end check against a running server with a fresh database.
//   BASE=http://localhost:3000 SETUP_TOKEN=... node test/smoke.js
// Optional: STRIPE_WEBHOOK_SECRET=whsec_... to also test the Stripe webhook
// (the server must be started with the same secret and a STRIPE_SECRET_KEY).
const assert = require('node:assert/strict');

const BASE = process.env.BASE || 'http://localhost:3000';
const TOKEN = process.env.SETUP_TOKEN;

let ipCounter = 10;
function client() {
  const jar = new Map();
  // Each client looks like its own visitor (the server trusts loopback proxies).
  const ip = `203.0.113.${ipCounter++}`;
  return async function call(path, { method = 'GET', body, headers = {}, raw } = {}) {
    const res = await fetch(BASE + path, {
      method,
      headers: {
        Origin: BASE,
        'X-Forwarded-For': ip,
        Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
    });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: res.status, data };
  };
}

const ok = (r, label) => {
  assert.ok(r.status < 300, `${label}: ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
};

(async () => {
  const owner = client();
  const cashier = client();
  const phone = client();
  const anon = client();

  // Setup and accounts
  assert.equal((await anon('/api/auth/setup', { method: 'POST', body: { token: 'wrong-token-xxxxxxxx', name: 'x', username: 'xxx', password: 'aaaaaaaaaaaa' } })).status, 403);
  ok(await owner('/api/auth/setup', { method: 'POST', body: { token: TOKEN, name: 'Olivia', username: 'olivia', password: 'owner-password-1' } }), 'setup');
  assert.equal((await anon('/api/auth/setup', { method: 'POST', body: { token: TOKEN, name: 'y', username: 'yyy', password: 'aaaaaaaaaaaa' } })).status, 409);
  ok(await owner('/api/admin/users', { method: 'POST', body: { role: 'cashier', name: 'Carl', username: 'carl', password: 'cashier-pass-1' } }), 'add cashier');
  ok(await owner('/api/admin/users', { method: 'POST', body: { role: 'admin', name: 'Ada', username: 'ada', password: 'admin-pass-123' } }), 'add admin');
  ok(await cashier('/api/auth/login', { method: 'POST', body: { username: 'carl', password: 'cashier-pass-1' } }), 'cashier login');
  assert.equal((await cashier('/api/admin/overview')).status, 403, 'cashier blocked from dashboard');
  const admin = client();
  ok(await admin('/api/auth/login', { method: 'POST', body: { username: 'ada', password: 'admin-pass-123' } }), 'admin login');
  assert.equal((await admin('/api/admin/users')).status, 403, 'admin blocked from accounts');
  ok(await admin('/api/admin/overview'), 'admin overview');
  console.log('ok  accounts and roles');

  // Cross-site request is refused
  const evil = await anon('/api/claim', { method: 'POST', headers: { Origin: 'https://evil.example' } });
  assert.equal(evil.status, 403);

  // Wrong passwords lock the account after 5 tries
  for (let i = 0; i < 5; i++) await anon('/api/auth/login', { method: 'POST', body: { username: 'ada', password: 'nope-nope-nope' } });
  assert.equal((await anon('/api/auth/login', { method: 'POST', body: { username: 'ada', password: 'admin-pass-123' } })).status, 401, 'locked');
  console.log('ok  origin check and lockout');

  // The rest needs demo payments (a server without Stripe keys).
  if (!process.env.STRIPE_WEBHOOK_SECRET) {
    // Online order: 1 for me + 2 for the pool (demo payments)
    ok(await owner('/api/admin/settings', { method: 'PATCH', body: { onlinePayments: true, priceCents: 500 } }), 'settings');
    const st = ok(await anon('/api/state'), 'state');
    assert.equal(st.onlinePayments, 'demo');
    assert.equal(st.available, 0);
    const ord = ok(await anon('/api/order', { method: 'POST', body: { selfQty: 1, giftQty: 2 } }), 'order');
    assert.equal((await anon('/api/order', { method: 'POST', body: { selfQty: 0, giftQty: 0 } })).status, 400);
    assert.equal((await anon('/api/order', { method: 'POST', body: { selfQty: 1, giftQty: 999 } })).status, 400);
    ok(await anon(`/api/order/${ord.orderId}/demo-pay`, { method: 'POST' }), 'demo pay');
    ok(await anon(`/api/order/${ord.orderId}/demo-pay`, { method: 'POST' }), 'demo pay twice is harmless');
    const o = ok(await anon(`/api/order/${ord.orderId}`), 'order status');
    assert.equal(o.status, 'paid');
    assert.equal(o.amountCents, 1500);
    assert.match(o.pickup.code, /^[A-Z0-9]{6}$/);
    assert.equal((await anon('/api/state')).data.available, 2, 'pool went up by 2, once');
    console.log('ok  online order with pickup code');

    // Free claim, one per phone
    const c1 = ok(await phone('/api/claim', { method: 'POST' }), 'claim');
    assert.match(c1.voucher.code, /^[A-Z0-9]{4}$/);
    const c2 = ok(await phone('/api/claim', { method: 'POST' }), 'claim again');
    assert.equal(c2.existing, true);
    assert.equal(c2.voucher.code, c1.voucher.code);
    assert.equal((await anon('/api/state')).data.available, 1, 'one held');
    console.log('ok  free claim');

    // Register: redeem free + pickup, cash sale
    const r1 = ok(await cashier('/api/register/redeem', { method: 'POST', body: { code: c1.voucher.code.toLowerCase() } }), 'redeem free');
    assert.equal(r1.kind, 'free');
    assert.equal((await cashier('/api/register/redeem', { method: 'POST', body: { code: c1.voucher.code } })).status, 404, 'no reuse');
    const r2 = ok(await cashier('/api/register/redeem', { method: 'POST', body: { code: o.pickup.code } }), 'redeem pickup');
    assert.equal(r2.kind, 'pickup');
    assert.equal(r2.qty, 1);
    ok(await cashier('/api/register/cash', { method: 'POST', body: { selfQty: 1, giftQty: 3 } }), 'cash sale');
    let reg = ok(await cashier('/api/register/state'), 'register state');
    assert.equal(reg.pool.patties, 4, '2 online + 3 cash - 1 given');
    assert.equal(reg.today.gifted, 5);
    assert.equal(reg.today.claimed, 1);
    assert.equal(reg.today.pickups, 1);
    assert.equal(reg.today.raisedCents, 1500 + 2000);
    console.log('ok  register: redeem and cash sale');

    // Race: 30 phones at once for 4 patties
    const phones = Array.from({ length: 30 }, () => client());
    const results = await Promise.all(phones.map((p) => p('/api/claim', { method: 'POST' })));
    const won = results.filter((r) => r.status === 200);
    assert.equal(won.length, 4, `exactly 4 winners, got ${won.length}`);
    assert.equal(new Set(won.map((r) => r.data.voucher.code)).size, 4);
    console.log('ok  30 simultaneous claims for 4 patties: 4 unique codes');

    // Adjust can't go below what's held
    assert.equal((await owner('/api/admin/adjust', { method: 'POST', body: { patties: -1, note: 'test' } })).status, 409);
    ok(await owner('/api/admin/adjust', { method: 'POST', body: { patties: 2, note: 'counted extra' } }), 'adjust');
    console.log('ok  pool adjust');

    // Paused cashier loses access at once
    const users = ok(await owner('/api/admin/users'), 'users').users;
    const carl = users.find((u) => u.username === 'carl');
    ok(await owner(`/api/admin/users/${carl.id}`, { method: 'PATCH', body: { active: false } }), 'pause');
    assert.equal((await cashier('/api/register/state')).status, 401);
    console.log('ok  pausing an account signs it out');
  }

  // Stripe webhook (only when the server has Stripe keys)
  if (process.env.STRIPE_WEBHOOK_SECRET) {
    const Stripe = require('stripe');
    const stripe = new Stripe('sk_test_x');
    const send = (event) => {
      const payload = JSON.stringify(event);
      const header = stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET });
      return anon('/api/stripe/webhook', { method: 'POST', raw: payload, headers: { 'Stripe-Signature': header, 'Content-Type': 'application/json' } });
    };
    const orderId = process.env.WEBHOOK_ORDER_ID;
    const before = (await owner('/api/admin/overview')).data.pool.patties;
    assert.equal((await anon('/api/stripe/webhook', { method: 'POST', raw: '{}', headers: { 'Stripe-Signature': 't=1,v1=bad', 'Content-Type': 'application/json' } })).status, 400);
    const paid = { id: 'evt_1', type: 'checkout.session.completed', data: { object: { id: 'cs_1', payment_status: 'paid', amount_total: 1000, currency: 'cad', metadata: { order_id: orderId }, client_reference_id: orderId, payment_intent: 'pi_1' } } };
    ok(await send(paid), 'webhook paid');
    assert.equal((await send(paid)).data.duplicate, true);
    const mid = (await owner('/api/admin/overview')).data.pool.patties;
    assert.equal(mid, before + 2, 'gift of 2 applied once');
    const wrong = { id: 'evt_2', type: 'checkout.session.completed', data: { object: { id: 'cs_2', payment_status: 'paid', amount_total: 1, currency: 'cad', metadata: { order_id: process.env.WEBHOOK_ORDER_ID2 }, payment_intent: 'pi_2' } } };
    ok(await send(wrong), 'webhook mismatch');
    assert.equal((await owner('/api/admin/overview')).data.pool.patties, mid, 'mismatched amount not applied');
    ok(await send({ id: 'evt_3', type: 'charge.refunded', data: { object: { payment_intent: 'pi_1', amount: 1000, amount_refunded: 1000 } } }), 'refund');
    assert.equal((await owner('/api/admin/overview')).data.pool.patties, before, 'refund took the 2 back');
    console.log('ok  stripe webhook: paid once, mismatch ignored, refund');
  }

  console.log('\nall checks passed');
})().catch((err) => {
  console.error('FAILED:', err.message);
  process.exit(1);
});
