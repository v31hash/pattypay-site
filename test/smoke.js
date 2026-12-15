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
  const person = (role, first, last, username, password, extra = {}) => ({ role, firstName: first, lastName: last, username, password, email: `${username}@example.com`, mustChangePassword: false, ...extra });
  assert.equal((await anon('/api/auth/setup', { method: 'POST', body: { token: 'wrong-token-xxxxxxxx', firstName: 'x', lastName: 'y', email: 'x@example.com', username: 'xxx', password: 'aaaaaaaaaaaa' } })).status, 403);
  ok(await owner('/api/auth/setup', { method: 'POST', body: { token: TOKEN, firstName: 'Olivia', lastName: 'Owner', email: 'olivia@example.com', username: 'olivia', password: 'owner-password-1' } }), 'setup');
  assert.equal((await anon('/api/auth/setup', { method: 'POST', body: { token: TOKEN, firstName: 'y', lastName: 'y', email: 'y@example.com', username: 'yyy', password: 'aaaaaaaaaaaa' } })).status, 409);
  ok(await owner('/api/admin/users', { method: 'POST', body: person('cashier', 'Carl', 'Mendes', 'carl', 'cashier-pass-1') }), 'add cashier');
  ok(await owner('/api/admin/users', { method: 'POST', body: person('admin', 'Ada', 'Lovelace', 'ada', 'admin-pass-123') }), 'add admin');
  assert.equal((await owner('/api/admin/users', { method: 'POST', body: person('admin', 'Dup', 'Email', 'dup', 'admin-pass-123', { email: 'ada@example.com' }) })).status, 409, 'email must be unique');
  assert.equal((await owner('/api/admin/users', { method: 'POST', body: person('admin', 'No', 'Email', 'noemail', 'admin-pass-123', { email: '' }) })).status, 400, 'email required');
  ok(await cashier('/api/auth/login', { method: 'POST', body: { username: 'carl', password: 'cashier-pass-1' } }), 'cashier login');
  assert.equal((await cashier('/api/admin/overview')).status, 403, 'cashier blocked from dashboard');
  const admin = client();
  ok(await admin('/api/auth/login', { method: 'POST', body: { username: 'ada', password: 'admin-pass-123' } }), 'admin login');
  const adminTeam = ok(await admin('/api/admin/team'), 'admin sees the team list');
  assert.deepEqual(adminTeam.invites, [], 'admins do not see invites');
  assert.equal(adminTeam.users.find((u) => u.username === 'carl').canDelete, true, 'admin can delete a cashier');
  assert.equal(adminTeam.users.find((u) => u.username === 'olivia').canDelete, false, 'admin cannot delete the owner');
  assert.equal(ok(await admin('/api/auth/me'), 'me').user.can.deleteUsers, true);
  assert.equal(ok(await cashier('/api/auth/me'), 'me').user.can.dashboard, false);
  for (const path of ['/login', '/account', '/register', '/admin']) {
    const page = await anon(path);
    assert.equal(page.status, 200, path);
    assert.ok(!String(page.data).includes('?v=dev'), `${path}: css and js links carry the version`);
  }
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
    const users = ok(await owner('/api/admin/team'), 'team').users;
    const carl = users.find((u) => u.username === 'carl');
    ok(await owner(`/api/admin/users/${carl.id}`, { method: 'PATCH', body: { active: false } }), 'pause');
    assert.equal((await cashier('/api/register/state')).status, 401);
    console.log('ok  pausing an account signs it out');
  }


  // ---------------------------------------------------------------- accounts
  if (!process.env.STRIPE_WEBHOOK_SECRET) {
    // Sign in with an email instead of a username
    const byEmail = client();
    ok(await byEmail('/api/auth/login', { method: 'POST', body: { username: 'Olivia@Example.com', password: 'owner-password-1' } }), 'login by email');
    const meData = ok(await byEmail('/api/auth/me'), 'me').user;
    assert.equal(meData.name, 'Olivia Owner');

    // Invite (no email server here, so the link comes back to the owner)
    const inv = ok(await owner('/api/admin/invites', { method: 'POST', body: { email: 'jordan@example.com', role: 'cashier' } }), 'invite');
    assert.equal(inv.emailed, false);
    const token = new URL(inv.link).searchParams.get('t');
    const info = ok(await anon(`/api/auth/invite?t=${token}`), 'invite info');
    assert.equal(info.valid, true);
    assert.equal(info.email, 'jordan@example.com');
    assert.equal(info.role, 'cashier');
    assert.equal(ok(await anon('/api/auth/username-available?u=carl'), 'uname').available, false);
    assert.equal(ok(await anon('/api/auth/username-available?u=jordan'), 'uname').available, true);
    const jordan = client();
    const joined = ok(await jordan('/api/auth/invite', { method: 'POST', body: { token, firstName: 'Jordan', lastName: 'Lee', username: 'jordan', password: 'jordan-pass-1' } }), 'accept invite');
    assert.equal(joined.home, '/register');
    const reg = ok(await jordan('/api/register/state'), 'invited cashier can use the register');
    assert.equal(reg.user.name, 'Jordan Lee');
    assert.equal((await anon('/api/auth/invite', { method: 'POST', body: { token, firstName: 'X', lastName: 'Y', username: 'again1', password: 'xxxxxxxxxxxx' } })).status, 410, 'invite works once');
    assert.equal(ok(await anon(`/api/auth/invite?t=${token}`), 'used').valid, false);
    assert.equal((await owner('/api/admin/invites', { method: 'POST', body: { email: 'jordan@example.com', role: 'admin' } })).status, 409, 'no invite for an existing email');

    // Resend replaces the link; cancel stops it
    const inv2 = ok(await owner('/api/admin/invites', { method: 'POST', body: { email: 'pat@example.com', role: 'admin' } }), 'invite 2');
    const team1 = ok(await owner('/api/admin/team'), 'team');
    const pending = team1.invites.find((i) => i.email === 'pat@example.com');
    const re = ok(await owner(`/api/admin/invites/${pending.id}/resend`, { method: 'POST' }), 'resend');
    assert.equal(ok(await anon(`/api/auth/invite?t=${new URL(inv2.link).searchParams.get('t')}`), 'old link').valid, false, 'old link stops working');
    ok(await owner(`/api/admin/invites/${pending.id}/cancel`, { method: 'POST' }), 'cancel');
    assert.equal(ok(await anon(`/api/auth/invite?t=${new URL(re.link).searchParams.get('t')}`), 'cancelled').valid, false);
    console.log('ok  email invites: create, join once, resend, cancel');

    // Set up now with "choose a new password at first sign-in"
    ok(await owner('/api/admin/users', { method: 'POST', body: person('cashier', 'Sam', 'New', 'samnew', 'starting-pass-1', { mustChangePassword: true }) }), 'create with must change');
    const sam = client();
    const l = ok(await sam('/api/auth/login', { method: 'POST', body: { username: 'samnew', password: 'starting-pass-1' } }), 'sam login');
    assert.equal(l.mustChangePassword, true);
    const blocked = await sam('/api/register/state');
    assert.equal(blocked.status, 403);
    assert.equal(blocked.data.mustChangePassword, true);
    assert.equal((await sam('/api/auth/password', { method: 'POST', body: { current: 'starting-pass-1', next: 'starting-pass-1' } })).status, 400, 'must differ');
    ok(await sam('/api/auth/password', { method: 'POST', body: { current: 'starting-pass-1', next: 'sams-own-pass-1' } }), 'sam changes password');
    ok(await sam('/api/register/state'), 'sam can use the register now');
    console.log('ok  starting password must be changed at first sign-in');

    // Developer: support, not staffing
    ok(await owner('/api/admin/users', { method: 'POST', body: person('developer', 'Dev', 'Eloper', 'dev', 'developer-pass-1') }), 'add developer');
    const dev = client();
    ok(await dev('/api/auth/login', { method: 'POST', body: { username: 'dev', password: 'developer-pass-1' } }), 'dev login');
    const ov = ok(await dev('/api/admin/overview'), 'dev overview');
    assert.equal(ov.can.teamManage, false);
    assert.equal(ov.can.system, true);
    const devTeam = ok(await dev('/api/admin/team'), 'dev sees team');
    ok(await dev('/api/admin/system'), 'dev sees system');
    ok(await dev('/api/admin/settings', { method: 'PATCH', body: { voucherMinutes: 15 } }), 'dev settings');
    assert.equal((await dev('/api/admin/users', { method: 'POST', body: person('cashier', 'No', 'Way', 'noway', 'xxxxxxxxxxxx') })).status, 403, 'dev cannot add people');
    assert.equal((await dev('/api/admin/invites', { method: 'POST', body: { email: 'no@example.com', role: 'cashier' } })).status, 403, 'dev cannot invite');
    const jordanRow = devTeam.users.find((u) => u.username === 'jordan');
    assert.equal((await dev(`/api/admin/users/${jordanRow.id}`, { method: 'PATCH', body: { active: false } })).status, 403, 'dev cannot pause');
    assert.equal((await dev(`/api/admin/users/${jordanRow.id}`, { method: 'PATCH', body: { role: 'admin' } })).status, 403, 'dev cannot change roles');
    assert.equal((await admin('/api/admin/system')).status, 403, 'admin has no system tab');
    console.log('ok  developer: settings, team view and system, but no staffing');

    // Password reset link (sent by the developer), used once
    const link = ok(await dev(`/api/admin/users/${jordanRow.id}/reset-link`, { method: 'POST' }), 'reset link');
    const rt = new URL(link.link).searchParams.get('t');
    assert.equal(ok(await anon(`/api/auth/reset?t=${rt}`), 'reset info').username, 'jordan');
    ok(await anon('/api/auth/reset', { method: 'POST', body: { token: rt, password: 'jordan-new-pass-1' } }), 'use reset');
    assert.equal((await anon('/api/auth/reset', { method: 'POST', body: { token: rt, password: 'jordan-new-pass-2' } })).status, 410, 'reset works once');
    assert.equal((await jordan('/api/register/state')).status, 401, 'reset signs out old sessions');
    ok(await client()('/api/auth/login', { method: 'POST', body: { username: 'jordan@example.com', password: 'jordan-new-pass-1' } }), 'login with new password');
    ok(await anon('/api/auth/forgot', { method: 'POST', body: { email: 'nobody@example.com' } }), 'forgot answers the same for unknown emails');
    console.log('ok  password reset links');

    // There must always be an owner
    const oliviaRow = devTeam.users.find((u) => u.username === 'olivia');
    assert.equal((await owner(`/api/admin/users/${oliviaRow.id}`, { method: 'PATCH', body: { role: 'developer' } })).status, 409, 'last owner cannot step down');
    ok(await owner('/api/admin/users', { method: 'POST', body: person('owner', 'Client', 'Owner', 'client', 'client-owner-pass-1') }), 'second owner');
    ok(await owner(`/api/admin/users/${oliviaRow.id}`, { method: 'PATCH', body: { role: 'developer' } }), 'step down to developer once there is another owner');
    console.log('ok  always at least one owner; handover to developer');

    // Owner corrects a name and adds an email; the developer can't
    const owner2 = client();
    ok(await owner2('/api/auth/login', { method: 'POST', body: { username: 'client', password: 'client-owner-pass-1' } }), 'owner 2 login');
    const samRow = ok(await owner2('/api/admin/team'), 'team').users.find((u) => u.username === 'samnew');
    ok(await owner2(`/api/admin/users/${samRow.id}`, { method: 'PATCH', body: { firstName: 'Samantha', lastName: 'Newton', email: 'sam.newton@example.com' } }), 'edit');
    const edited = ok(await owner2('/api/admin/team'), 'team').users.find((u) => u.id === samRow.id);
    assert.equal(edited.firstName, 'Samantha');
    assert.equal(edited.email, 'sam.newton@example.com');
    assert.equal((await owner2(`/api/admin/users/${samRow.id}`, { method: 'PATCH', body: { email: 'jordan@example.com' } })).status, 409, 'email must stay unique');
    assert.equal((await owner2(`/api/admin/users/${samRow.id}`, { method: 'PATCH', body: { email: 'not-an-email' } })).status, 400);
    assert.equal((await dev(`/api/admin/users/${samRow.id}`, { method: 'PATCH', body: { firstName: 'Nope' } })).status, 403, 'developer cannot edit people');
    console.log('ok  owner edits a name and email');

    // Delete: owner anyone but themselves; admin cashiers only; developer never
    ok(await owner2('/api/admin/users', { method: 'POST', body: person('cashier', 'Del', 'Me', 'delme', 'delete-me-pass-1') }), 'add cashier to delete');
    ok(await owner2('/api/admin/users', { method: 'POST', body: person('admin', 'Other', 'Admin', 'admin2', 'admin-two-pass-1') }), 'add second admin');
    const delme = client();
    ok(await delme('/api/auth/login', { method: 'POST', body: { username: 'delme', password: 'delete-me-pass-1' } }), 'delme login');
    let team = ok(await owner2('/api/admin/team'), 'team').users;
    const row = (name) => team.find((u) => u.username === name);
    const clientRow = row('client');
    assert.equal((await dev(`/api/admin/users/${row('delme').id}`, { method: 'DELETE' })).status, 403, 'developer cannot delete');
    assert.equal((await admin(`/api/admin/users/${row('admin2').id}`, { method: 'DELETE' })).status, 403, 'admin cannot delete an admin');
    assert.equal((await admin(`/api/admin/users/${clientRow.id}`, { method: 'DELETE' })).status, 403, 'admin cannot delete an owner');
    assert.equal((await owner2(`/api/admin/users/${clientRow.id}`, { method: 'DELETE' })).status, 403, 'nobody deletes themselves');
    ok(await admin(`/api/admin/users/${row('delme').id}`, { method: 'DELETE' }), 'admin deletes a cashier');
    assert.equal((await delme('/api/register/state')).status, 401, 'deleted account is signed out');
    assert.equal((await client()('/api/auth/login', { method: 'POST', body: { username: 'delme', password: 'delete-me-pass-1' } })).status, 401, 'deleted account cannot sign in');
    assert.equal((await client()('/api/auth/login', { method: 'POST', body: { username: 'delme@example.com', password: 'delete-me-pass-1' } })).status, 401, 'not by email either');
    team = ok(await owner2('/api/admin/team'), 'team').users;
    assert.equal(row('delme'), undefined, 'deleted account leaves the team list');
    assert.equal(ok(await anon('/api/auth/username-available?u=delme'), 'uname').available, true, 'username is free again');
    ok(await owner2('/api/admin/users', { method: 'POST', body: person('cashier', 'Del', 'Again', 'delme', 'delete-me-pass-2') }), 'email and username can be reused');
    ok(await owner2(`/api/admin/users/${row('admin2').id}`, { method: 'DELETE' }), 'owner deletes an admin');
    const acts = ok(await owner2('/api/admin/overview'), 'overview').activity;
    assert.ok(acts.some((a) => a.type === 'account' && /deleted cashier delme \(Del Me\)/.test(a.note)), 'delete is logged with the name');
    console.log('ok  delete: owner anyone, admin cashiers, developer never, history kept');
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
