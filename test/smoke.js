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
    assert.equal(st.poolWaiting, false);
    assert.equal(st.available, undefined, 'no pool count on public pages');
    const ord = ok(await anon('/api/order', { method: 'POST', body: { selfQty: 1, giftQty: 2 } }), 'order');
    assert.equal((await anon('/api/order', { method: 'POST', body: { selfQty: 0, giftQty: 0 } })).status, 400);
    assert.equal((await anon('/api/order', { method: 'POST', body: { selfQty: 1, giftQty: 999 } })).status, 400);
    ok(await anon(`/api/order/${ord.orderId}/demo-pay`, { method: 'POST' }), 'demo pay');
    ok(await anon(`/api/order/${ord.orderId}/demo-pay`, { method: 'POST' }), 'demo pay twice is harmless');
    const o = ok(await anon(`/api/order/${ord.orderId}`), 'order status');
    assert.equal(o.status, 'paid');
    assert.equal(o.amountCents, 1500);
    assert.match(o.pickup.code, /^[A-Z0-9]{6}$/);
    assert.equal(ok(await owner('/api/admin/overview'), 'overview').pool.available, 2, 'pool went up by 2, once');
    assert.equal(ok(await anon('/api/state'), 'state').poolWaiting, true);
    console.log('ok  online order with pickup code');

    // Free claim: an email is needed; one open code per phone
    assert.equal((await phone('/api/claim', { method: 'POST', body: {} })).status, 400, 'email needed');
    assert.equal((await phone('/api/claim', { method: 'POST', body: { email: 'not-an-email' } })).status, 400, 'email checked');
    const c1 = ok(await phone('/api/claim', { method: 'POST', body: { email: 'Sara@Example.com' } }), 'claim');
    assert.match(c1.voucher.code, /^[A-Z0-9]{4}$/);
    const c2 = ok(await phone('/api/claim', { method: 'POST', body: { email: 'sara@example.com' } }), 'claim again');
    assert.equal(c2.existing, true);
    assert.equal(c2.voucher.code, c1.voucher.code);
    assert.equal(ok(await owner('/api/admin/overview'), 'overview').pool.available, 1, 'one held');
    console.log('ok  free claim');

    // Register: redeem free + pickup, cash sale
    const r1 = ok(await cashier('/api/register/redeem', { method: 'POST', body: { code: c1.voucher.code.toLowerCase() } }), 'redeem free');
    assert.equal(r1.kind, 'free');
    assert.equal((await cashier('/api/register/redeem', { method: 'POST', body: { code: c1.voucher.code } })).status, 404, 'no reuse');
    const r2 = ok(await cashier('/api/register/redeem', { method: 'POST', body: { code: o.pickup.code } }), 'redeem pickup');
    assert.equal(r2.kind, 'pickup');
    assert.equal(r2.qty, 1);
    const cash = ok(await cashier('/api/register/cash', { method: 'POST', body: { selfQty: 1, giftQty: 3, email: 'Sam@Example.com' } }), 'cash sale');
    assert.match(cash.receipt, /^R-\d{4,}$/, 'cash sale gets a receipt number');
    assert.equal(cash.emailed, true, 'receipt emailed (printed locally)');
    assert.equal((await cashier('/api/register/cash', { method: 'POST', body: { selfQty: 1, giftQty: 0, email: 'nope' } })).status, 400, 'receipt email checked');
    let reg = ok(await cashier('/api/register/state'), 'register state');
    assert.equal(reg.pool.patties, 4, '2 online + 3 cash - 1 given');
    assert.equal(reg.today.gifted, 5);
    assert.equal(reg.today.claimed, 1);
    assert.equal(reg.today.pickups, 1);
    assert.equal(reg.today.raisedCents, 1500 + 2000);
    console.log('ok  register: redeem and cash sale');

    // One free patty per email and per phone a day; staff can't claim
    const phoneUsed = await phone('/api/claim', { method: 'POST', body: { email: 'someone-else@example.com' } });
    assert.equal(phoneUsed.status, 429, 'same phone, other email');
    assert.equal(phoneUsed.data.phoneUsed, true);
    const emailUsed = await client()('/api/claim', { method: 'POST', body: { email: 'sara@example.com' } });
    assert.equal(emailUsed.status, 429, 'same email, other phone');
    assert.equal(emailUsed.data.emailUsed, true);
    assert.equal((await client()('/api/claim', { method: 'POST', body: { email: 'CARL@example.com' } })).data.staff, true, 'staff email blocked');
    assert.equal((await cashier('/api/claim', { method: 'POST', body: { email: 'friend@example.com' } })).status, 403, 'signed-in staff blocked');
    console.log('ok  free limits: one per email, one per phone, no staff');

    // Staff give a free patty at the counter: emailed and redeemed at once
    const freeBefore = ok(await cashier('/api/register/state'), 'state').pool.available;
    const sent = ok(await cashier('/api/register/free-code', { method: 'POST', body: { email: 'jamal@example.com' } }), 'free patty given at the counter');
    assert.equal(sent.sentTo, 'j***@example.com');
    assert.match(sent.code, /^[A-Z0-9]{4}$/);
    let fs1 = ok(await cashier('/api/register/state'), 'state');
    assert.equal(fs1.pool.available, freeBefore - 1, 'redeemed straight away');
    assert.ok(!fs1.vouchers.some((v) => v.code === sent.code), 'not in open free codes');
    assert.ok(fs1.activity.some((a) => a.type === 'redeem' && a.note === 'counter' && a.code === sent.code), 'logged as given at the counter');
    assert.equal((await cashier('/api/register/redeem', { method: 'POST', body: { code: sent.code } })).status, 404, 'code already used');
    // The patty didn't go out: only the one who gave it can put it back
    assert.equal((await owner(`/api/register/free/${sent.voucherId}/put-back`, { method: 'POST' })).status, 409, 'someone else cannot put it back');
    ok(await cashier(`/api/register/free/${sent.voucherId}/put-back`, { method: 'POST' }), 'put back');
    fs1 = ok(await cashier('/api/register/state'), 'state');
    assert.equal(fs1.pool.available, freeBefore, 'back in the pool');
    assert.ok(fs1.activity.some((a) => a.type === 'putback' && a.code === sent.code), 'put back is logged');
    assert.equal((await cashier(`/api/register/free/${sent.voucherId}/put-back`, { method: 'POST' })).status, 409, 'only once');
    // Putting it back frees the email for today
    const sent2 = ok(await cashier('/api/register/free-code', { method: 'POST', body: { email: 'jamal@example.com' } }), 'given again after put back');
    assert.notEqual(sent2.code, sent.code);
    assert.equal((await cashier('/api/register/free-code', { method: 'POST', body: { email: 'jamal@example.com' } })).status, 429, 'one per email');
    assert.equal((await cashier('/api/register/free-code', { method: 'POST', body: { email: 'carl@example.com' } })).status, 403, 'not to themselves');
    assert.equal((await cashier('/api/register/free-code', { method: 'POST', body: { email: 'olivia@example.com' } })).status, 403, 'not to any team member');
    assert.equal((await client()('/api/claim', { method: 'POST', body: { email: 'jamal@example.com' } })).status, 429, 'emailed code counts for the day');
    console.log('ok  free patty given at the counter, and put back');

    // Receipts and where the gifts went (oldest gift first)
    const list = ok(await owner('/api/admin/receipts'), 'receipts').receipts;
    assert.equal(list.length, 2);
    const online = list.find((r) => r.channel === 'online');
    assert.deepEqual(online.gifts, { given: 2, held: 0, waiting: 0, takenBack: 0 }, 'free claim and the counter patty both came from the online gifts');
    assert.equal(list.find((r) => r.channel === 'cash').gifts.waiting, 3);
    const det = ok(await owner(`/api/admin/receipts/${online.no}`), 'receipt detail');
    assert.deepEqual(det.gifts.map((g) => g.state), ['given', 'given']);
    assert.equal(det.gifts[0].email, 's***@example.com', 'claimer email masked');
    assert.ok(det.gifts[1].sentBy, 'the counter patty shows who gave it');
    assert.equal(ok(await owner(`/api/admin/receipts?q=${online.receipt}`), 'search').receipts.length, 1, 'search by R-number');
    assert.equal(ok(await owner(`/api/admin/receipts?q=${o.pickup.code}`), 'search').receipts[0].no, online.no, 'search by pickup code');
    assert.equal((await cashier('/api/admin/receipts')).status, 403, 'cashiers do not see receipts');
    const acts = ok(await owner('/api/admin/overview'), 'overview').activity;
    assert.ok(acts.some((a) => a.type === 'redeem' && a.gift_receipt_no === online.no), 'free patty shows which receipt it came from');
    const thanks = ok(await anon(`/api/order/${ord.orderId}`), 'thanks');
    assert.equal(thanks.receipt, online.receipt);
    assert.equal(thanks.lines.length, 2);
    console.log('ok  receipts: numbers, search, gift trail');

    // How-to videos: signed-in team only, each role gets its own
    assert.equal((await anon('/help/video.mp4')).status, 401, 'video needs sign-in');
    const help = ok(await cashier('/api/help'), 'help info');
    assert.equal(help.title, 'how to use the register');
    assert.equal(help.seen, false);
    const vid = await fetch(`${BASE}/help/video.mp4`, { headers: { Range: 'bytes=0-99', Cookie: '' } });
    assert.equal(vid.status, 401, 'no cookie, no video');
    ok(await cashier('/api/help/seen', { method: 'POST' }), 'seen');
    assert.equal(ok(await cashier('/api/help'), 'help info').seen, true, 'new tag goes once watched');
    assert.equal(ok(await owner('/api/help'), 'owner help').parts.length, 4, 'owner gets the owner video');
    console.log('ok  how-to videos');

    // Race: 30 phones at once for the 3 patties not held
    const phones = Array.from({ length: 30 }, () => client());
    const results = await Promise.all(phones.map((p, i) => p('/api/claim', { method: 'POST', body: { email: `racer${i}@example.com` } })));
    const won = results.filter((r) => r.status === 200);
    assert.equal(won.length, 3, `exactly 3 winners, got ${won.length}`);
    assert.equal(new Set(won.map((r) => r.data.voucher.code)).size, 3);
    console.log('ok  30 simultaneous claims for 3 patties: 3 unique codes');

    // Adjust can't go below what's held
    assert.equal((await owner('/api/admin/adjust', { method: 'POST', body: { patties: -1, note: 'test' } })).status, 409);
    ok(await owner('/api/admin/adjust', { method: 'POST', body: { patties: 2, note: 'counted extra' } }), 'adjust');
    console.log('ok  pool adjust');

    // Scan to pay: a QR on the register, paid on the customer's phone
    let rs = ok(await cashier('/api/register/state'), 'state');
    assert.equal(rs.canScanToPay, true, 'demo payments count as set up');
    assert.equal(rs.qrMinutes, 5);
    const poolBefore = rs.pool.available;
    const sale = ok(await cashier('/api/register/qr', { method: 'POST', body: { selfQty: 1, giftQty: 1 } }), 'show QR');
    assert.equal(sale.status, 'waiting');
    assert.ok(sale.secondsLeft > 280 && sale.secondsLeft <= 300, `5 minutes to pay, got ${sale.secondsLeft}`);
    assert.equal(ok(await cashier('/api/register/state'), 'state').openQr, sale.id, 'comes back after a reload');
    const svg = await fetch(`${BASE}/api/register/qr/${sale.id}/code.svg`, { headers: { Cookie: '' } });
    assert.equal(svg.status, 401, 'QR image needs sign-in');
    const img = await cashier(`/api/register/qr/${sale.id}/code.svg`);
    assert.ok(String(img.data).startsWith('<svg'), 'QR is an svg');
    const hop = await fetch(`${BASE}/q/${sale.id}`, { redirect: 'manual' });
    assert.equal(hop.status, 303);
    assert.ok(hop.headers.get('location').includes(`/paid?o=${sale.id}`), 'the QR link goes on to the payment page');
    assert.equal(ok(await anon(`/api/order/${sale.id}`), 'order').status, 'pending');
    assert.equal(ok(await cashier(`/api/register/qr/${sale.id}`), 'check').status, 'waiting');
    ok(await anon(`/api/order/${sale.id}/demo-pay`, { method: 'POST' }), 'customer pays');
    const paidSale = ok(await cashier(`/api/register/qr/${sale.id}`), 'check');
    assert.equal(paidSale.status, 'paid', 'flips to paid');
    assert.match(paidSale.receipt, /^R-\d+$/);
    assert.equal(paidSale.poolAvailable, poolBefore + 1, 'gift went into the pool');
    const phonePage = ok(await anon(`/api/order/${sale.id}`), 'paid page');
    assert.equal(phonePage.receipt, paidSale.receipt, 'phone shows the same receipt number');
    assert.equal(phonePage.channel, 'booth');
    rs = ok(await cashier('/api/register/state'), 'state');
    assert.equal(rs.openQr, null);
    assert.ok(rs.activity.some((a) => a.type === 'sale' && a.channel === 'booth'), 'sold by QR in activity');
    const boothReceipt = ok(await owner(`/api/admin/receipts?q=${paidSale.receipt}`), 'search').receipts[0];
    assert.equal(boothReceipt.channel, 'booth');
    // Cancel: nothing charged, nothing taken, no receipt number
    const sale2 = ok(await cashier('/api/register/qr', { method: 'POST', body: { selfQty: 2, giftQty: 0 } }), 'show QR');
    const gone = ok(await cashier(`/api/register/qr/${sale2.id}/cancel`, { method: 'POST' }), 'cancel');
    assert.equal(gone.status, 'cancelled');
    assert.equal(gone.receipt, undefined);
    const hop2 = await fetch(`${BASE}/q/${sale2.id}`, { redirect: 'manual' });
    assert.equal(hop2.headers.get('location'), `/paid?o=${sale2.id}`, 'a cancelled QR no longer reaches the payment page');
    rs = ok(await cashier('/api/register/state'), 'state');
    assert.ok(rs.activity.some((a) => a.type === 'qrcancel'), 'cancel is logged');
    assert.equal((await cashier('/api/register/qr', { method: 'POST', body: { selfQty: 0, giftQty: 0 } })).status, 400, 'empty sale');
    assert.equal((await anon('/api/register/qr', { method: 'POST', body: { selfQty: 1, giftQty: 0 } })).status, 401, 'team only');
    console.log('ok  scan to pay: QR, paid, cancelled');

    // Tap to pay: the card is taken in Stripe's phone app, matched by note or amount
    const tapPay = async (amountCents, note) => ok(await cashier('/api/register/tap-demo', { method: 'POST', body: { amountCents, note } }), 'tap payment');
    const poolAt = async () => ok(await cashier('/api/register/state'), 'state').pool.available;
    const t1 = ok(await cashier('/api/register/tap', { method: 'POST', body: { selfQty: 1, giftQty: 1 } }), 'start tap');
    assert.equal(t1.status, 'waiting');
    assert.match(t1.receipt, /^R-\d+$/, 'tap sale has its number up front');
    assert.equal(ok(await cashier('/api/register/state'), 'state').openTap, t1.id, 'comes back after a reload');
    let rl = ok(await owner('/api/admin/receipts'), 'receipts');
    assert.equal(rl.receipts.find((r) => r.receipt === t1.receipt).status, 'waiting', 'shows as waiting on receipts');
    const pool1 = await poolAt();
    assert.equal((await tapPay(t1.amountCents, `patty ${t1.receipt}`)).result, 'matched');
    let tv = ok(await cashier(`/api/register/tap/${t1.id}`), 'check');
    assert.equal(tv.status, 'paid');
    assert.equal(tv.match, 'note');
    assert.equal(await poolAt(), pool1 + 1, 'gift went into the pool');
    // No note: matched by the amount when it's the only one
    const t2 = ok(await cashier('/api/register/tap', { method: 'POST', body: { selfQty: 1, giftQty: 0 } }), 'start tap');
    assert.equal((await tapPay(t2.amountCents)).result, 'matched');
    assert.equal(ok(await cashier(`/api/register/tap/${t2.id}`), 'check').match, 'amount');
    // Two of the same amount and no note: kept for the owner to check
    const t3 = ok(await cashier('/api/register/tap', { method: 'POST', body: { selfQty: 1, giftQty: 0 } }), 'start tap');
    const t4 = ok(await cashier('/api/register/tap', { method: 'POST', body: { selfQty: 1, giftQty: 0 } }), 'start tap');
    assert.equal((await tapPay(t3.amountCents)).result, 'kept');
    // A different amount never matches, even with the right note
    assert.equal((await tapPay(t3.amountCents + 100, t3.receipt)).result, 'kept');
    let chk = ok(await owner('/api/admin/tap-payments'), 'tap payments');
    assert.equal(chk.payments.length, 2);
    assert.equal(chk.canDecide, true);
    const twoSales = chk.payments.find((p) => p.amountCents === t3.amountCents);
    assert.equal(twoSales.sales.length, 2, 'both sales offered');
    const wrongAmount = chk.payments.find((p) => p.amountCents !== t3.amountCents);
    assert.equal((await owner(`/api/admin/tap-payments/${wrongAmount.id}/link`, { method: 'POST', body: { orderId: t3.id } })).status, 409, 'amounts must match');
    ok(await owner(`/api/admin/tap-payments/${wrongAmount.id}/ignore`, { method: 'POST' }), 'set aside');
    ok(await owner(`/api/admin/tap-payments/${twoSales.id}/link`, { method: 'POST', body: { orderId: t3.id } }), 'link');
    tv = ok(await cashier(`/api/register/tap/${t3.id}`), 'check');
    assert.equal(tv.status, 'paid');
    assert.equal(tv.match, 'manual');
    // Cancelled: keeps its number; a late payment can be linked by hand
    const gone4 = ok(await cashier(`/api/register/tap/${t4.id}/cancel`, { method: 'POST' }), 'cancel tap');
    assert.equal(gone4.status, 'cancelled');
    rl = ok(await owner('/api/admin/receipts'), 'receipts');
    assert.equal(rl.receipts.find((r) => r.receipt === t4.receipt).status, 'cancelled', 'cancelled keeps its number');
    assert.equal((await tapPay(t4.amountCents, t4.receipt)).result, 'kept', 'a cancelled sale is never matched by itself');
    assert.equal(rl.tapToCheck, 0);
    chk = ok(await owner('/api/admin/tap-payments'), 'tap payments');
    assert.equal(chk.payments[0].sales[0].id, t4.id, 'the sale its note names comes first');
    ok(await owner(`/api/admin/tap-payments/${chk.payments[0].id}/link`, { method: 'POST', body: { orderId: t4.id } }), 'link late payment');
    assert.equal(ok(await owner(`/api/admin/receipts/${t4.receipt}`), 'receipt').status, 'paid');
    // Linked later: dated when the customer paid, not when it was linked
    const t7 = ok(await cashier('/api/register/tap', { method: 'POST', body: { selfQty: 1, giftQty: 0 } }), 'start tap');
    ok(await cashier(`/api/register/tap/${t7.id}/cancel`, { method: 'POST' }), 'cancel tap');
    ok(await cashier('/api/register/tap-demo', { method: 'POST', body: { amountCents: t7.amountCents, note: t7.receipt, ago: 3 * 3600 } }), 'old payment');
    chk = ok(await owner('/api/admin/tap-payments'), 'tap payments');
    const p7 = chk.payments.find((p) => p.sales[0] && p.sales[0].id === t7.id);
    ok(await owner(`/api/admin/tap-payments/${p7.id}/link`, { method: 'POST', body: { orderId: t7.id } }), 'link old payment');
    const r7 = ok(await owner(`/api/admin/receipts/${t7.receipt}`), 'receipt');
    assert.ok(Math.abs(new Date(r7.paidAt) - new Date(p7.paidAt)) < 2000, 'paid at the payment time');
    assert.ok(Date.now() - new Date(r7.paidAt) > 2 * 3600 * 1000, 'not when it was linked');
    // Split purchase: part cash, the card pays the rest
    assert.equal((await cashier('/api/register/tap', { method: 'POST', body: { selfQty: 2, giftQty: 0, splitCashCents: 999999 } })).status, 400, 'cash part must be less than the total');
    const sp = ok(await cashier('/api/register/tap', { method: 'POST', body: { selfQty: 2, giftQty: 0, splitCashCents: 500 } }), 'start split');
    assert.equal(sp.splitCashCents, 500);
    assert.equal(sp.cardCents, sp.amountCents - 500);
    assert.equal((await tapPay(sp.amountCents, sp.receipt)).result, 'kept', 'the full amount is not the card part');
    assert.equal((await tapPay(sp.cardCents, sp.receipt)).result, 'matched', 'the card part matches');
    const spr = ok(await owner(`/api/admin/receipts/${sp.receipt}`), 'receipt');
    assert.equal(spr.amountCents, sp.amountCents, 'total stays the whole sale');
    assert.deepEqual([spr.split.cardCents, spr.split.cashCents], [sp.cardCents, 500]);
    // Split with scan to pay: the QR is for the card part
    const sq = ok(await cashier('/api/register/qr', { method: 'POST', body: { selfQty: 2, giftQty: 0, splitCashCents: 300 } }), 'split QR');
    assert.equal(sq.cardCents, sq.amountCents - 300);
    assert.equal(sq.splitCashCents, 300);
    ok(await cashier(`/api/register/qr/${sq.id}/cancel`, { method: 'POST' }), 'cancel QR');
    // A split missed at the booth: the rest marked as cash
    const ms = ok(await cashier('/api/register/tap', { method: 'POST', body: { selfQty: 3, giftQty: 0 } }), 'start tap');
    ok(await cashier(`/api/register/tap/${ms.id}/cancel`, { method: 'POST' }), 'cancel tap');
    assert.equal((await tapPay(ms.amountCents - 700, ms.receipt)).result, 'kept');
    chk = ok(await owner('/api/admin/tap-payments'), 'tap payments');
    const pms = chk.payments.find((p) => p.note === ms.receipt && p.amountCents === ms.amountCents - 700);
    assert.equal(pms.sales[0].id, ms.id, 'the sale the note names comes first');
    const extra = chk.payments.find((p) => p.note === sp.receipt);
    ok(await owner(`/api/admin/tap-payments/${extra.id}/ignore`, { method: 'POST' }), 'set aside');
    const cms = ok(await owner(`/api/admin/tap-payments/${pms.id}/link`, { method: 'POST', body: { orderId: ms.id, anyway: true, restCash: true, why: 'paid $7 cash' } }), 'rest in cash');
    assert.equal(cms.splitCashCents, 700);
    const msr = ok(await owner(`/api/admin/receipts/${ms.receipt}`), 'receipt');
    assert.equal(msr.amountCents, ms.amountCents, 'total stays');
    assert.equal(msr.tapDiff, null, 'not short');
    assert.equal(msr.split.cashCents, 700);
    assert.equal(msr.split.note, 'paid $7 cash');
    assert.ok(msr.split.by);
    assert.equal(msr.lines.reduce((s, l) => s + l.cents, 0), msr.amountCents);
    // The note without the R still matches
    const t6 = ok(await cashier('/api/register/tap', { method: 'POST', body: { selfQty: 1, giftQty: 0 } }), 'start tap');
    assert.equal((await tapPay(t6.amountCents, t6.receipt.replace('R-', ''))).result, 'matched', 'note without the R');
    assert.equal(ok(await cashier(`/api/register/tap/${t6.id}`), 'check').match, 'note');
    // Confirm anyway: a different amount, put on its sale by hand
    const t5 = ok(await cashier('/api/register/tap', { method: 'POST', body: { selfQty: 2, giftQty: 0 } }), 'start tap');
    ok(await cashier(`/api/register/tap/${t5.id}/cancel`, { method: 'POST' }), 'cancel tap');
    const no5 = Number(t5.receipt.replace('R-', ''));
    assert.equal((await tapPay(t5.amountCents - 75, String(no5))).result, 'kept', 'different amount is kept');
    chk = ok(await owner('/api/admin/tap-payments'), 'tap payments');
    const p5 = chk.payments.find((p) => p.noteNames === no5);
    assert.ok(p5, 'the note is read without the R');
    assert.equal(p5.sales[0].id, t5.id, 'the sale it names comes first, whatever its amount');
    assert.equal(p5.sales[0].named, true);
    assert.equal(p5.sales[0].amountCents, t5.amountCents);
    assert.match(p5.sales[0].what, /2 for the buyer/);
    assert.equal((await owner(`/api/admin/tap-payments/${p5.id}/link`, { method: 'POST', body: { orderId: t5.id } })).status, 409, 'different amount needs confirm anyway');
    assert.equal((await cashier(`/api/admin/tap-payments/${p5.id}/link`, { method: 'POST', body: { orderId: t5.id, anyway: true } })).status, 403, 'cashiers cannot confirm');
    const c5 = ok(await owner(`/api/admin/tap-payments/${p5.id}/link`, { method: 'POST', body: { orderId: t5.id, anyway: true, why: 'typed it wrong' } }), 'confirm anyway');
    assert.equal(c5.diffCents, -75);
    const r5 = ok(await owner(`/api/admin/receipts/${t5.receipt}`), 'receipt');
    assert.equal(r5.status, 'paid');
    assert.equal(r5.amountCents, t5.amountCents - 75, 'total is what stripe took');
    assert.equal(r5.tapDiff.cents, -75);
    assert.equal(r5.tapDiff.note, 'typed it wrong');
    assert.ok(r5.tapDiff.by, 'who confirmed it');
    assert.equal(r5.lines.reduce((s, l) => s + l.cents, 0), r5.amountCents, 'lines add up to what was paid');
    assert.ok(r5.lines.some((l) => l.diff && /less than the sale/.test(l.label)));
    rl = ok(await owner(`/api/admin/receipts?q=${t5.receipt}`), 'receipts');
    assert.equal(rl.receipts[0].tapDiffCents, -75);
    assert.equal(ok(await owner('/api/admin/tap-payments'), 'tap payments').payments.some((p) => p.id === p5.id), false, 'off the list');
    rs = ok(await cashier('/api/register/state'), 'state');
    assert.ok(rs.activity.some((a) => a.type === 'sale' && a.channel === 'tap'), 'sold by tap in activity');
    assert.ok(rs.activity.some((a) => a.type === 'tapcancel'), 'tap cancel in activity');
    console.log('ok  tap to pay: note, amount, to check, link, cancel, confirm anyway');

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
    assert.equal(ov.can.teamManage, true, 'developer has the owner\'s access');
    assert.equal(ov.can.menuEdit, true);
    assert.equal(ov.can.system, true);
    const devTeam = ok(await dev('/api/admin/team'), 'dev sees team');
    ok(await dev('/api/admin/system'), 'dev sees system');
    ok(await dev('/api/admin/settings', { method: 'PATCH', body: { voucherMinutes: 15 } }), 'dev settings');
    // Same as the owner: add, change role, pause and delete people...
    const devMade = ok(await dev('/api/admin/users', { method: 'POST', body: person('cashier', 'Dev', 'Made', 'devmade', 'dev-made-pass-1') }), 'dev adds a person');
    ok(await dev(`/api/admin/users/${devMade.id}`, { method: 'PATCH', body: { role: 'admin' } }), 'dev changes a role');
    ok(await dev(`/api/admin/users/${devMade.id}`, { method: 'PATCH', body: { active: false } }), 'dev pauses');
    ok(await dev(`/api/admin/users/${devMade.id}`, { method: 'DELETE' }), 'dev deletes');
    // ...but not the owner's own account
    const ownerRow = devTeam.users.find((u) => u.role === 'owner');
    assert.equal((await dev(`/api/admin/users/${ownerRow.id}`, { method: 'PATCH', body: { active: false } })).status, 403, 'dev cannot pause the owner');
    assert.equal((await dev(`/api/admin/users/${ownerRow.id}`, { method: 'PATCH', body: { firstName: 'Nope' } })).status, 403, "dev cannot edit the owner");
    assert.equal((await dev(`/api/admin/users/${ownerRow.id}`, { method: 'DELETE' })).status, 403, 'dev cannot delete the owner');
    assert.equal((await admin('/api/admin/system')).status, 403, 'admin has no system tab');
    console.log("ok  developer: the owner's access, except the owner's own account");

    const devRow0 = () => devTeam.users.find((u) => u.username === 'dev');
    // Password reset link (sent by the developer), used once
    const link = ok(await dev(`/api/admin/users/${devTeam.users.find((u) => u.username === 'jordan').id}/reset-link`, { method: 'POST' }), 'reset link');
    const rt = new URL(link.link).searchParams.get('t');
    assert.equal(ok(await anon(`/api/auth/reset?t=${rt}`), 'reset info').username, 'jordan');
    ok(await anon('/api/auth/reset', { method: 'POST', body: { token: rt, password: 'jordan-new-pass-1' } }), 'use reset');
    assert.equal((await anon('/api/auth/reset', { method: 'POST', body: { token: rt, password: 'jordan-new-pass-2' } })).status, 410, 'reset works once');
    assert.equal((await jordan('/api/register/state')).status, 401, 'reset signs out old sessions');
    ok(await client()('/api/auth/login', { method: 'POST', body: { username: 'jordan@example.com', password: 'jordan-new-pass-1' } }), 'login with new password');
    ok(await anon('/api/auth/forgot', { method: 'POST', body: { email: 'nobody@example.com' } }), 'forgot answers the same for unknown emails');
    console.log('ok  password reset links');

    // One owner, always
    const oliviaRow = devTeam.users.find((u) => u.username === 'olivia');
    assert.equal((await owner(`/api/admin/users/${oliviaRow.id}`, { method: 'PATCH', body: { role: 'developer' } })).status, 409, 'the owner cannot step down');
    assert.equal((await owner('/api/admin/users', { method: 'POST', body: person('owner', 'Client', 'Owner', 'client', 'client-owner-pass-1') })).status, 409, 'no second owner');
    assert.equal((await owner('/api/admin/invites', { method: 'POST', body: { email: 'owner2@example.com', role: 'owner' } })).status, 409, 'no owner invite');
    assert.equal((await owner(`/api/admin/users/${devRow0().id}`, { method: 'PATCH', body: { role: 'owner' } })).status, 409, 'no promoting to owner');
    console.log('ok  one owner, always');

    // Owner corrects a name and adds an email; the developer can't
    const owner2 = client();
    ok(await owner2('/api/auth/login', { method: 'POST', body: { username: 'olivia', password: 'owner-password-1' } }), 'owner 2 login');
    const samRow = ok(await owner2('/api/admin/team'), 'team').users.find((u) => u.username === 'samnew');
    ok(await owner2(`/api/admin/users/${samRow.id}`, { method: 'PATCH', body: { firstName: 'Samantha', lastName: 'Newton', email: 'sam.newton@example.com' } }), 'edit');
    const edited = ok(await owner2('/api/admin/team'), 'team').users.find((u) => u.id === samRow.id);
    assert.equal(edited.firstName, 'Samantha');
    assert.equal(edited.email, 'sam.newton@example.com');
    assert.equal((await owner2(`/api/admin/users/${samRow.id}`, { method: 'PATCH', body: { email: 'jordan@example.com' } })).status, 409, 'email must stay unique');
    assert.equal((await owner2(`/api/admin/users/${samRow.id}`, { method: 'PATCH', body: { email: 'not-an-email' } })).status, 400);
    console.log('ok  owner edits a name and email');

    // Delete: owner anyone but themselves; admin cashiers only; developer never
    ok(await owner2('/api/admin/users', { method: 'POST', body: person('cashier', 'Del', 'Me', 'delme', 'delete-me-pass-1') }), 'add cashier to delete');
    ok(await owner2('/api/admin/users', { method: 'POST', body: person('admin', 'Other', 'Admin', 'admin2', 'admin-two-pass-1') }), 'add second admin');
    const delme = client();
    ok(await delme('/api/auth/login', { method: 'POST', body: { username: 'delme', password: 'delete-me-pass-1' } }), 'delme login');
    let team = ok(await owner2('/api/admin/team'), 'team').users;
    const row = (name) => team.find((u) => u.username === name);
    const clientRow = row('olivia');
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
    console.log('ok  delete: owner anyone, admin cashiers, history kept');

    // Menu & stock: only the owner, or someone the owner gives the privilege
    const M = '/api/admin/menu';
    assert.equal(ok(await admin(M), 'admin sees menu & stock').canEdit, false);
    assert.equal((await admin(`${M}/drinks`, { method: 'POST', body: { brand: 'Nope', flavour: 'X', priceCents: 100 } })).status, 403, 'admin needs the privilege');
    assert.equal(ok(await dev(M), 'dev sees menu & stock').canEdit, true, 'developer always can edit');
    assert.equal((await owner2('/api/admin/settings', { method: 'PATCH', body: {} })).status, 200);
    assert.equal((await admin('/api/admin/settings', { method: 'PATCH', body: { priceCents: 600 } })).status, 403, 'price needs the privilege');

    // A patty price change is logged old → new, then put back
    const p0 = ok(await owner2('/api/admin/overview'), 'overview').settings.priceCents;
    ok(await owner2(`${M}/patty`, { method: 'PATCH', body: { priceCents: p0 + 25 } }), 'patty price');
    const plog = ok(await owner2('/api/admin/activity?kind=team'), 'activity').activity[0];
    assert.equal(plog.note, `patty price ${p0} → ${p0 + 25} cents`);
    ok(await owner2(`${M}/patty`, { method: 'PATCH', body: { priceCents: p0 } }), 'patty price back');
    const zero = ok(await owner2(`${M}/drinks`, { method: 'POST', body: { brand: 'Coca-Cola', flavour: 'Zero', priceCents: 200, stock: 3, warnAt: 1, paidCents: 180 } }), 'add drink').id;
    const spare = ok(await owner2(`${M}/drinks`, { method: 'POST', body: { brand: 'coca-cola', flavour: 'Cherry', priceCents: 200 } }), 'add drink 2').id;
    assert.equal((await owner2(`${M}/drinks`, { method: 'POST', body: { brand: 'Coca-Cola', flavour: 'Zero', priceCents: 200 } })).status, 409, 'no duplicates');
    let menu = ok(await owner2(M), 'menu');
    assert.deepEqual(menu.brands, ['Coca-Cola'], 'brand typed in another case joins the same brand');
    assert.equal(menu.patty.stock, null, 'patties not counted yet');
    // Count enough for the patties owed to the pool, plus 5 to sell
    const base = menu.patty.poolWaiting + 5;
    ok(await owner2(`${M}/patty/stock`, { method: 'POST', body: { mode: 'count', qty: base, note: 'first count' } }), 'patty count');
    assert.equal((await owner2(`${M}/patty/stock`, { method: 'POST', body: { mode: 'count', qty: base } })).status, 400, 'same count changes nothing');

    // Owner gives the admin the privilege; the developer gets it for testing
    const adaRow = ok(await owner2('/api/admin/team'), 'team').users.find((u) => u.username === 'ada');
    const devRow = ok(await owner2('/api/admin/team'), 'team').users.find((u) => u.username === 'dev');
    ok(await owner2(`/api/admin/users/${adaRow.id}`, { method: 'PATCH', body: { canMenu: true } }), 'give admin the privilege');
    assert.equal((await owner2(`/api/admin/users/${devRow.id}`, { method: 'PATCH', body: { canMenu: true } })).status, 400, 'developer has it already');
    assert.equal(ok(await admin('/api/auth/me'), 'me').user.can.menuEdit, true);
    ok(await admin(`${M}/drinks/${zero}/stock`, { method: 'POST', body: { mode: 'received', qty: 2, note: 'costco', paidCents: 140 } }), 'admin receives stock');
    const devMenu = ok(await dev(M), 'dev menu');
    assert.equal(devMenu.testing, false);
    ok(await dev(`${M}/drinks/${spare}/stock`, { method: 'POST', body: { mode: 'received', qty: 1, paidCents: 65 } }), 'developer receives stock');
    menu = ok(await owner2(M), 'menu');
    assert.equal(menu.history.find((h) => h.item === 'Coca-Cola Cherry' && h.kind === 'received').testing, false, "developer's change is not marked testing");
    assert.equal(menu.drinks.find((d) => d.id === zero).stock, 5);
    const cashierRow = ok(await owner2('/api/admin/team'), 'team').users.find((u) => u.username === 'samnew');
    assert.equal((await owner2(`/api/admin/users/${cashierRow.id}`, { method: 'PATCH', body: { canMenu: true } })).status, 400, 'not for cashiers');

    // Cash sale with drinks: patties and drinks come off stock
    const sam2 = client();
    ok(await sam2('/api/auth/login', { method: 'POST', body: { username: 'samnew', password: 'sams-own-pass-1' } }), 'cashier login');
    const regState = ok(await sam2('/api/register/state'), 'register');
    assert.equal(regState.pattyStock, base);
    assert.equal((await sam2('/api/register/cash', { method: 'POST', body: { selfQty: 1, giftQty: 0, drinks: [{ id: zero, qty: 9 }] } })).status, 409, 'not more drinks than in stock');
    assert.equal((await sam2('/api/register/cash', { method: 'POST', body: { selfQty: 50, giftQty: 0 } })).status, 409, 'not more patties than are left');
    const sale = ok(await sam2('/api/register/cash', { method: 'POST', body: { selfQty: 1, giftQty: 0, drinks: [{ id: zero, qty: 2 }] } }), 'cash sale with drinks');
    assert.equal(sale.amountCents, 500 + 2 * 200);
    menu = ok(await owner2(M), 'menu');
    assert.equal(menu.patty.stock, base - 1, 'patty handed over');
    assert.equal(menu.drinks.find((d) => d.id === zero).stock, 3, 'drinks sold');
    assert.equal(menu.drinks.find((d) => d.id === zero).sold, 2);

    // Online order with a drink: pickup code covers both
    const ordD = ok(await anon('/api/order', { method: 'POST', body: { selfQty: 1, giftQty: 0, drinks: [{ id: zero, qty: 1 }] } }), 'order with drink');
    ok(await anon(`/api/order/${ordD.orderId}/demo-pay`, { method: 'POST' }), 'pay');
    const paid = ok(await anon(`/api/order/${ordD.orderId}`), 'order');
    assert.equal(paid.amountCents, 700);
    assert.deepEqual(paid.drinks, [{ name: 'Coca-Cola Zero', qty: 1 }]);
    const picked = ok(await sam2('/api/register/redeem', { method: 'POST', body: { code: paid.pickup.code } }), 'pickup');
    assert.deepEqual(picked.drinks, [{ name: 'Coca-Cola Zero', qty: 1 }]);
    menu = ok(await owner2(M), 'menu');
    assert.equal(menu.patty.stock, base - 2, 'pickup patty handed over');
    assert.equal(menu.drinks.find((d) => d.id === zero).stock, 2, 'drink off stock once paid');

    // Sold drinks keep their name and can't be deleted; unsold ones can
    assert.equal((await owner2(`${M}/drinks/${zero}`, { method: 'PATCH', body: { flavour: 'Lime' } })).status, 409, 'name locked after a sale');
    ok(await owner2(`${M}/drinks/${zero}`, { method: 'PATCH', body: { priceCents: 250 } }), 'price can change');
    assert.equal((await owner2(`${M}/drinks/${zero}`, { method: 'DELETE' })).status, 409, 'sold drinks stay');
    ok(await owner2(`${M}/drinks/${spare}`, { method: 'PATCH', body: { flavour: 'Vanilla' } }), 'unsold drink can be renamed');
    ok(await owner2(`${M}/drinks/${spare}`, { method: 'DELETE' }), 'unsold drink can be deleted');
    assert.equal(ok(await anon('/api/order/' + ordD.orderId), 'order').drinks[0].name, 'Coca-Cola Zero');

    // Off sale hides it from customers; sold out shows as sold out
    ok(await owner2(`${M}/drinks/${zero}`, { method: 'PATCH', body: { onSale: false } }), 'off sale');
    assert.equal(ok(await anon('/api/state'), 'state').drinks.length, 0, 'hidden from customers');
    assert.equal((await anon('/api/order', { method: 'POST', body: { selfQty: 0, giftQty: 1, drinks: [{ id: zero, qty: 1 }] } })).status, 409, 'off-sale drink cannot be ordered');
    // Patties left = stock less what's owed to the pool and to pickups
    const poolNow = ok(await owner2(M), 'menu').patty.poolWaiting;
    ok(await owner2(`${M}/patty/stock`, { method: 'POST', body: { mode: 'count', qty: poolNow + 2 } }), 'count');
    assert.equal(ok(await anon('/api/state'), 'state').pattiesLeft, 2);
    assert.equal((await anon('/api/order', { method: 'POST', body: { selfQty: 1, giftQty: 2 } })).status, 409, 'for me + gifts capped at patties left');
    assert.equal((await sam2('/api/register/cash', { method: 'POST', body: { selfQty: 0, giftQty: 3 } })).status, 409, 'cash gifts capped too');
    const ordP = ok(await anon('/api/order', { method: 'POST', body: { selfQty: 2, giftQty: 0 } }), 'order the last 2');
    ok(await anon(`/api/order/${ordP.orderId}/demo-pay`, { method: 'POST' }), 'pay');
    assert.equal(ok(await anon('/api/state'), 'state').pattiesLeft, 0, 'an uncollected pickup still counts');
    assert.equal((await anon('/api/order', { method: 'POST', body: { selfQty: 0, giftQty: 1 } })).status, 409, 'sold out for gifts too');
    ok(await owner2(`${M}/patty/stock`, { method: 'POST', body: { mode: 'count', qty: 0 } }), 'count 0 patties');
    const st0 = ok(await anon('/api/state'), 'state');
    assert.equal(st0.pattySoldOut, true);
    assert.equal((await anon('/api/order', { method: 'POST', body: { selfQty: 1, giftQty: 0 } })).status, 409, 'no patties when sold out');
    console.log('ok  menu & stock: drinks, stock counts, privilege, sold out');

    // Stock cost: every delivery needs what was paid; average cost each
    assert.equal((await owner2(`${M}/patty/stock`, { method: 'POST', body: { mode: 'received', qty: 50 } })).status, 400, 'a delivery needs what was paid');
    assert.equal((await owner2(`${M}/drinks`, { method: 'POST', body: { brand: 'Sprite', flavour: 'Lemon-lime', priceCents: 200, stock: 6 } })).status, 400, 'starting stock needs what was paid');
    assert.equal((await owner2(`${M}/patty/stock`, { method: 'POST', body: { mode: 'received', qty: 600, paidCents: 130 } })).status, 400, 'the price of one typed as the total is refused');
    assert.equal((await owner2(`${M}/drinks`, { method: 'POST', body: { brand: 'Oasis', flavour: 'Water', priceCents: 150, stock: 96, paidCents: 33 } })).status, 400, 'same for a new drink');
    ok(await owner2(`${M}/patty/stock`, { method: 'POST', body: { mode: 'received', qty: 50, paidCents: 2500 } }), 'patties at 50 cents');
    ok(await owner2(`${M}/patty/stock`, { method: 'POST', body: { mode: 'received', qty: 50, paidCents: 3500 } }), 'patties at 70 cents');
    menu = ok(await owner2(M), 'menu');
    assert.equal(menu.patty.costEach, 60, 'average cost blends');
    assert.equal(menu.patty.valueCents, 6000);
    assert.equal(menu.drinks.find((d) => d.id === zero).costEach, 64, 'drink average: 3 at 60, then 2 at 70');
    ok(await owner2(`${M}/patty/stock`, { method: 'POST', body: { mode: 'count', qty: 99, note: 'dropped one' } }), 'count one short');
    menu = ok(await owner2(M), 'menu');
    assert.equal(menu.patty.costEach, 60, 'a count keeps the average');
    assert.equal(menu.history[0].costCents, -60, 'the missing one is logged as lost');
    assert.ok(menu.stockCost.today.boughtCents >= 6000 && menu.stockCost.today.lostCents === 60, 'stock cost card');
    ok(await owner2('/api/admin/users', { method: 'POST', body: person('admin', 'Plain', 'Admin', 'admin3', 'admin-three-pass-1') }), 'add an admin without the privilege');
    const adminTwo = client();
    ok(await adminTwo('/api/auth/login', { method: 'POST', body: { username: 'admin3', password: 'admin-three-pass-1' } }), 'admin3 login');
    const viewOnlyMenu = ok(await adminTwo(M), 'menu without the privilege');
    assert.equal(viewOnlyMenu.patty.costEach, null, 'no costs without the privilege');
    assert.equal(viewOnlyMenu.stockCost, undefined);
    ok(await sam2('/api/register/cash', { method: 'POST', body: { selfQty: 1, giftQty: 0 } }), 'sell a patty');

    // Money: only the owner, the developer and privileged admins
    assert.equal((await sam2('/api/admin/money')).status, 403, 'cashiers never');
    assert.equal((await adminTwo('/api/admin/money')).status, 403, 'admins need the privilege');
    assert.equal((await adminTwo('/api/admin/costs')).status, 403);
    ok(await dev('/api/admin/money'), 'developer sees money');
    ok(await admin('/api/admin/money'), 'privileged admin sees money');
    let m = ok(await owner2('/api/admin/money'), 'money today');
    assert.equal(m.kind, 'today');
    assert.equal(m.stock.lostCents, 60);
    assert.ok(m.stock.outCents >= 60, 'the patty sold counts its cost');
    assert.equal(m.toCoverCents, m.stock.outCents + m.stock.lostCents + m.otherCents + m.fees.cents);
    assert.equal(m.profitCents, m.takenInCents - m.stock.outCents);
    assert.equal(m.sold.buyer.costCents >= 60, true);

    // Events and other costs
    const ymd = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(d);
    const today = ymd(new Date());
    const plus = (n) => { const [y, mo, d] = today.split('-').map(Number); return new Date(Date.UTC(y, mo - 1, d + n)).toISOString().slice(0, 10); };
    const dim = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).getUTCDate();
    const ev = ok(await owner2('/api/admin/events', { method: 'POST', body: { name: 'Winter Market', firstDay: today, lastDay: plus(2) } }), 'add event').id;
    assert.equal((await owner2('/api/admin/events', { method: 'POST', body: { name: 'Clash', firstDay: plus(1), lastDay: plus(5) } })).status, 409, "events can't overlap");
    assert.equal((await owner2('/api/admin/events', { method: 'POST', body: { name: 'Backwards', firstDay: plus(9), lastDay: plus(8) } })).status, 400);
    ok(await owner2('/api/admin/costs', { method: 'POST', body: { label: 'booth fee', amountCents: 45000, how: 'event', eventId: ev } }), 'event cost');
    ok(await owner2('/api/admin/costs', { method: 'POST', body: { label: 'staff', amountCents: 12000, how: 'eventday', eventId: ev } }), 'each day of the event');
    ok(await owner2('/api/admin/costs', { method: 'POST', body: { label: 'booth rent', amountCents: 31000, how: 'month' } }), 'monthly');
    ok(await owner2('/api/admin/costs', { method: 'POST', body: { label: 'gloves', amountCents: 4000, how: 'once', onDate: today } }), 'once');
    ok(await owner2('/api/admin/costs', { method: 'POST', body: { label: 'later', amountCents: 999, how: 'once', onDate: plus(3) } }), 'once, another day');
    assert.equal((await owner2('/api/admin/costs', { method: 'POST', body: { label: 'x', amountCents: 0, how: 'day' } })).status, 400, 'amount needed');
    assert.equal((await owner2('/api/admin/costs', { method: 'POST', body: { label: 'x', amountCents: 100, how: 'event' } })).status, 400, 'which event');
    const list = ok(await owner2('/api/admin/costs'), 'costs list');
    assert.equal(list.costs.length, 5);
    assert.match(list.costs[0].countedText, /spread over its 3 days \(\$150\.00 a day\)/);
    m = ok(await owner2('/api/admin/money'), 'money today');
    assert.equal(m.otherCents, 15000 + 12000 + Math.round(31000 / dim) + 4000, "today's share of each cost");
    assert.ok(m.switch.some((x) => x.key === `event:${ev}`), 'the event is on the switch');
    const me2 = ok(await owner2(`/api/admin/money?view=event:${ev}`), 'event view');
    // Activity: pages of 50, older with ?before, one kind with ?kind
    const act1 = ok(await owner2('/api/admin/activity'), 'activity');
    assert.ok(act1.activity.length > 0 && act1.activity.length <= 50);
    assert.ok(act1.total >= act1.activity.length);
    const oldest = act1.activity[act1.activity.length - 1].id;
    const act2 = ok(await owner2(`/api/admin/activity?before=${oldest}`), 'older activity');
    assert.ok(act2.activity.every((a) => a.id < oldest), 'only older entries');
    const actT = ok(await owner2('/api/admin/activity?kind=team'), 'team activity');
    assert.ok(actT.activity.every((a) => ['account', 'signin', 'settings', 'note'].includes(a.type)));
    assert.equal(ok(await owner2('/api/admin/activity?kind=nonsense'), 'bad kind').kind, 'all');
    // The register's break-even box: the event on today; dollars only for the owner
    const rbOwner = ok(await owner2('/api/register/break-even'), 'register break even');
    assert.equal(rbOwner.kind, 'event');
    assert.match(rbOwner.label, /Winter Market/);
    assert.equal(rbOwner.withMoney, true);
    assert.equal(rbOwner.toCoverCents, me2.toCoverCents, 'same numbers as the event view');
    assert.equal(rbOwner.daysLeft, 2);
    ok(await owner2('/api/admin/users', { method: 'POST', body: person('cashier', 'Bea', 'Even', 'beaeven', 'cashier-pass-9') }), 'add cashier');
    const bea = client();
    ok(await bea('/api/auth/login', { method: 'POST', body: { username: 'beaeven', password: 'cashier-pass-9' } }), 'cashier login');
    const rbCashier = ok(await bea('/api/register/break-even'), 'register break even, cashier');
    assert.equal(rbCashier.withMoney, false);
    assert.equal(rbCashier.kind, 'event');
    for (const k of ['takenInCents', 'toCoverCents', 'shortCents', 'pastCents']) assert.equal(rbCashier[k], undefined, `no ${k} for cashiers`);
    assert.equal(typeof rbCashier.fillPct, 'number');
    assert.equal(rbCashier.pattiesToGo, rbOwner.pattiesToGo);
    assert.equal(me2.kind, 'event');
    assert.equal(me2.dayN, 1);
    assert.equal(me2.otherCents, m.otherCents);
    const mm = ok(await owner2('/api/admin/money?view=month'), 'month view');
    assert.ok(mm.takenInCents >= m.takenInCents);
    assert.equal(mm.chart.bars.length, Number(today.slice(8)));
    if (m.breakEven.reached) assert.ok(m.takenInCents >= m.toCoverCents);
    else assert.equal(m.breakEven.shortCents, m.toCoverCents - m.takenInCents);
    ok(await owner2(`/api/admin/events/${ev}`, { method: 'DELETE' }), 'remove event');
    assert.equal(ok(await owner2('/api/admin/costs'), 'costs').costs.length, 3, "an event's costs go with it");
    console.log('ok  stock cost, profit, break even, events and other costs');

    // Offers: free drinks (ticked ones) or a patty price; one per sale, the
    // bigger saving; patties for the pool never count; a free drink is optional.
    ok(await owner2(`${M}/patty/stock`, { method: 'POST', body: { mode: 'received', qty: 60, paidCents: 3000 } }), 'patties for offers');
    const grace = ok(await owner2(`${M}/drinks`, { method: 'POST', body: { brand: 'Grace', flavour: 'Kola Champagne', priceCents: 200, stock: 10, warnAt: 1, paidCents: 900 } }), 'add Grace').id;
    const pricey = ok(await owner2(`${M}/drinks`, { method: 'POST', body: { brand: 'Grace', flavour: 'Sorrel', priceCents: 300, stock: 10, warnAt: 1, paidCents: 1500 } }), 'add a dearer drink').id;
    const P = ok(await sam2('/api/register/state'), 'register state').priceCents;
    assert.equal((await sam2('/api/admin/offers')).status, 403, 'cashiers cannot see offers');
    assert.equal((await adminTwo('/api/admin/offers', { method: 'POST', body: {} })).status, 403, 'admins need the privilege');
    assert.equal((await owner2('/api/admin/offers', { method: 'POST', body: { name: 'none ticked', kind: 'drinks', patties: 2, freeQty: 1, drinkIds: [] } })).status, 400, 'tick a drink');
    assert.equal((await owner2('/api/admin/offers', { method: 'POST', body: { name: 'no deal', kind: 'price', patties: 2, priceCents: 2 * P } })).status, 400, 'a price must be a deal');
    const drinkDeal = ok(await owner2('/api/admin/offers', { method: 'POST', body: { name: 'Two patty deal', kind: 'drinks', patties: 2, freeQty: 1, drinkIds: [grace] } }), 'free drink offer').id;
    const bundle = ok(await owner2('/api/admin/offers', { method: 'POST', body: { name: '2 for less', kind: 'price', patties: 2, priceCents: 2 * P - 150, repeat: true } }), 'patty price offer').id;
    ok(await owner2('/api/admin/offers', { method: 'POST', body: { name: 'Online only', kind: 'price', patties: 1, priceCents: P - 400, atRegister: false } }), 'online only offer');
    const os = ok(await owner2('/api/admin/offers'), 'offers list');
    assert.equal(os.offers.length, 3);
    assert.match(os.offers.find((o) => o.id === drinkDeal).getText, /1 free drink: Grace Kola Champagne/);
    assert.equal(ok(await sam2('/api/register/state'), 'register state').offers.length, 2, 'register shows its offers only');
    const graceBefore = ok(await owner2(M), 'menu').drinks.find((d) => d.id === grace).stock;
    const cash = async (body) => ok(await sam2('/api/register/cash', { method: 'POST', body: { giftQty: 0, ...body } }), 'offer sale');
    let r = await cash({ selfQty: 2, drinks: [{ id: grace, qty: 1 }] });
    assert.equal(r.amountCents, 2 * P, 'the free drink beats the patty price');
    assert.ok(r.lines.includes('offer: Two patty deal'), 'the offer is a receipt line');
    r = await cash({ selfQty: 2, drinks: [{ id: grace, qty: 1 }, { id: pricey, qty: 1 }] });
    assert.equal(r.amountCents, 2 * P + 300, 'only ticked drinks go free');
    r = await cash({ selfQty: 2 });
    assert.equal(r.amountCents, 2 * P - 150, 'no drink: the patty price applies');
    r = await cash({ selfQty: 4 });
    assert.equal(r.amountCents, 4 * P - 300, 'for every 2');
    r = await cash({ selfQty: 3 });
    assert.equal(r.amountCents, 3 * P - 150, '3 patties: one pair at the deal price');
    r = await cash({ selfQty: 0, giftQty: 2 });
    assert.equal(r.amountCents, 2 * P, 'patties for the pool never count');
    r = await cash({ selfQty: 1, giftQty: 1 });
    assert.equal(r.amountCents, 2 * P, 'one for them and one for the pool is not 2');
    assert.equal(ok(await owner2(M), 'menu').drinks.find((d) => d.id === grace).stock, graceBefore - 2, 'free drinks come off stock');
    ok(await owner2(`/api/admin/offers/${bundle}/active`, { method: 'POST', body: { active: false } }), 'turn an offer off');
    r = await cash({ selfQty: 2 });
    assert.equal(r.amountCents, 2 * P, 'an offer that is off does nothing');
    const mo = ok(await owner2('/api/admin/money'), 'money');
    assert.equal(mo.sold.offers.cents, 200 + 200 + 150 + 300 + 150, 'offers given on the today tab');
    ok(await owner2(`/api/admin/offers/${drinkDeal}`, { method: 'DELETE' }), 'remove an offer');
    // Cash received and change; the public page never sees the pool count.
    assert.equal((await sam2('/api/register/cash', { method: 'POST', body: { selfQty: 1, giftQty: 0, cashCents: P - 1 } })).status, 400, 'not enough cash is refused');
    r = await cash({ selfQty: 1, cashCents: 2000 });
    assert.equal(r.changeCents, 2000 - P, 'change to give back');
    const pub = ok(await anon('/api/state'), 'public state');
    assert.equal(pub.available, undefined, 'no pool count on public pages');
    assert.equal(typeof pub.poolWaiting, 'boolean');
    // Case deal: a whole case of one flavour at the case price
    const caseDrink = ok(await owner2(`${M}/drinks`, { method: 'POST', body: { brand: 'Salaam', flavour: 'Mango', priceCents: 200, stock: 20, warnAt: 1, paidCents: 1800 } }), 'add a drink by the case').id;
    {
      const dk = { id: caseDrink, priceCents: 200 };
      assert.equal((await owner2('/api/admin/offers', { method: 'POST', body: { name: 'Bad case', kind: 'case', cases: [{ drinkId: dk.id, size: 6, priceCents: 6 * dk.priceCents }] } })).status, 400, 'a case at full price is not a deal');
      const caseOffer = ok(await owner2('/api/admin/offers', { method: 'POST', body: { name: 'Case deal', kind: 'case', repeat: false, cases: [{ drinkId: dk.id, size: 6, priceCents: 6 * dk.priceCents - 150 }] } }), 'case offer').id;
      const liveCase = ok(await anon('/api/state'), 'state').offers.find((o) => o.id === caseOffer);
      assert.deepEqual(liveCase.cases, [{ id: dk.id, size: 6, priceCents: 6 * dk.priceCents - 150 }]);
      const cs = await cash({ selfQty: 0, drinks: [{ id: dk.id, qty: 7 }] });
      const csr = ok(await owner2(`/api/admin/receipts/${cs.receipt}`), 'receipt');
      assert.equal(csr.amountCents, 7 * dk.priceCents - 150, 'one case at the case price, one loose');
      assert.ok(csr.lines.some((l) => l.offer && /Case deal \(1 case\)/.test(l.label)));
      // The "new" tag: off unless ticked, and shown in today's offers
      assert.equal(liveCase.showNew, false);
      ok(await owner2(`/api/admin/offers/${caseOffer}`, { method: 'PATCH', body: { name: 'Case deal', kind: 'case', showNew: true, cases: [{ drinkId: dk.id, size: 6, priceCents: 6 * dk.priceCents - 150 }] } }), 'new tag');
      assert.equal(ok(await anon('/api/state'), 'state').offers.find((o) => o.id === caseOffer).showNew, true);
      ok(await owner2(`/api/admin/offers/${caseOffer}`, { method: 'DELETE' }), 'remove case offer');
    }
    console.log('ok  offers: free drinks, patty price, best one, pool patties, on and off');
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
