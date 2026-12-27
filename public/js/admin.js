/* -----------------------------------------------------------------------
  DASHBOARD
  ------------------------------------------------------------------------ */
(function () {
  'use strict';

  const { $, el, api, money, toast, poll, time, dateTime, activityLine } = PP;
  let me = null;
  let pool = null; // the pool's numbers, for correct the pool
  let can = {};
  let formDirty = false;
  let started = false;
  let inviteDays = 3;
  let menu = null;
  let account = null;
  const TABS = ['today', 'receipts', 'stock', 'settings', 'pool', 'team', 'system', 'account'];

  /* ---------- TABS ---------- */
  // The tab is kept in the address (/admin#receipts), so the menu, the back
  // button and bookmarks open the right one.
  for (const b of document.querySelectorAll('#tabs button')) {
    b.addEventListener('click', () => {
      history.replaceState(null, '', `#${b.dataset.tab}`);
      showTab(b.dataset.tab);
    });
  }
  window.addEventListener('hashchange', () => showTab(tabFromHash()));
  function tabFromHash() {
    const name = location.hash.slice(1) === 'orders' ? 'receipts' : location.hash.slice(1); // the old name
    const tab = document.querySelector(`#tabs button[data-tab="${TABS.includes(name) ? name : 'today'}"]`);
    return tab && !tab.classList.contains('hidden') ? tab.dataset.tab : 'today';
  }
  function showTab(name) {
    if (menu) menu.setCurrent(name === 'account' ? 'account' : 'admin');
    for (const b of document.querySelectorAll('#tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
    for (const p of document.querySelectorAll('[data-panel]')) p.classList.toggle('hidden', p.dataset.panel !== name);
    if (name === 'receipts') loadReceipts().catch((err) => toast(err.message, 'bad'));
    if (name === 'team') loadTeam().catch((err) => toast(err.message, 'bad'));
    if (name === 'system') loadSystem().catch((err) => toast(err.message, 'bad'));
    if (name === 'account' && account) account.fill(me);
    if (name === 'account') PP.helpVideo($('#helpVideo'));
    if (name === 'stock') PPStock.load(me).catch((err) => toast(err.message, 'bad'));
    if (name === 'today' && can.money) PPMoney.today(true).catch((err) => toast(err.message, 'bad'));
    if (name === 'settings' && can.money) PPMoney.settings().catch((err) => toast(err.message, 'bad'));
    if (name === 'settings' && can.money) PPOfferSettings.load().catch((err) => toast(err.message, 'bad'));
  }
  // Hide what this role can't use (the server checks again on every call).
  function applyAbilities() {
    for (const node of document.querySelectorAll('[data-can]')) node.classList.toggle('hidden', !can[node.dataset.can]);
  }

  /* ---------- TODAY ---------- */
  function render(d) {
    me = { ...me, ...d.me };
    can = d.can;
    applyAbilities();
    const cur = d.currency;
    pool = d.pool;
    updateAdjust();
    $('#tAvail').textContent = d.pool.available;
    $('#tHeld').textContent = d.pool.held;
    $('#tGifted').textContent = d.today.gifted;
    $('#tClaimed').textContent = d.today.claimed;
    $('#tPickups').textContent = d.today.pickups;
    $('#tRaised').textContent = money(d.today.raisedCents, cur);

    const hints = [];
    if (!d.me.email) hints.push('add your email under account, so you can get password reset links.');
    if (d.lowStock && d.lowStock.length) hints.push(`low stock: ${d.lowStock.join(', ')}. see menu & stock.`);
    if (d.paymentsReady && !d.settings.onlinePayments) hints.push('stripe is connected. turn on online orders in settings when you are ready.');
    if (!d.paymentsReady && can.system) hints.push('online orders need stripe keys. see the system tab.');
    $('#hints').classList.toggle('hidden', !hints.length);
    $('#hints').replaceChildren(el('h3', { text: 'to do' }), ...hints.map((h) => el('p', { class: 'small', text: h })));

    actCur = cur;
    if (act.kind === 'all') mergeNew(d.activity);
    else loadNewActivity().catch(() => {});

    if (!formDirty) fillSettings(d.settings);
  }

  /* ---------- ACTIVITY ---------- */
  // The dashboard's activity: the latest 50 come with each refresh; show
  // more loads 50 older at a time and keeps them; a type button narrows it.
  const act = { kind: 'all', rows: [], total: 0, more: false, loading: false };
  let actCur;
  function renderActivity() {
    $('#activity').replaceChildren(...act.rows.map((a) => el('li', {}, el('span', { text: activityLine(a, actCur) }), el('span', { class: 'muted', text: dateTime(a.at) }))));
    if (!act.rows.length) $('#activity').append(el('li', {}, el('span', { class: 'muted', text: 'nothing here yet.' })));
    $('#activityMore').classList.toggle('hidden', !act.more);
    $('#activityEnd').classList.toggle('hidden', act.more || act.rows.length <= 50);
    $('#activityShown').textContent = act.total ? `showing ${act.rows.length} of ${act.total.toLocaleString()}` : '';
  }
  // New entries go on top; the ones already loaded stay.
  function mergeNew(rows) {
    const top = act.rows.length ? act.rows[0].id : 0;
    const fresh = rows.filter((a) => a.id > top);
    if (!act.rows.length) {
      act.rows = rows.slice();
      act.more = rows.length >= 50;
      refreshCount().catch(() => {});
    } else {
      act.rows = [...fresh, ...act.rows];
      act.total += fresh.length;
    }
    renderActivity();
  }
  async function refreshCount() {
    const r = await api(`/api/admin/activity?kind=${act.kind}&after=999999999999`);
    act.total = r.total;
    renderActivity();
  }
  async function loadNewActivity() {
    if (!act.rows.length || act.loading) return;
    const r = await api(`/api/admin/activity?kind=${act.kind}&after=${act.rows[0].id}`);
    if (r.kind !== act.kind) return;
    mergeNew(r.activity);
  }
  async function loadActivity(older) {
    if (act.loading) return;
    act.loading = true;
    $('#activityMore').disabled = true;
    try {
      const last = act.rows.length ? act.rows[act.rows.length - 1].id : null;
      const r = await api(`/api/admin/activity?kind=${act.kind}${older && last ? `&before=${last}` : ''}`);
      if (r.kind !== act.kind) return;
      act.rows = older ? [...act.rows, ...r.activity.filter((a) => !last || a.id < last)] : r.activity;
      act.total = r.total;
      act.more = r.more;
      renderActivity();
    } catch (err) {
      toast(err.message, 'bad');
    } finally {
      act.loading = false;
      $('#activityMore').disabled = false;
    }
  }
  $('#activityMore').addEventListener('click', () => loadActivity(true));
  for (const b of document.querySelectorAll('[data-act-kind]')) {
    b.addEventListener('click', () => {
      if (act.kind === b.dataset.actKind) return;
      act.kind = b.dataset.actKind;
      for (const x of document.querySelectorAll('[data-act-kind]')) {
        x.classList.toggle('on', x === b);
        x.setAttribute('aria-pressed', String(x === b));
      }
      act.rows = [];
      act.total = 0;
      renderActivity();
      loadActivity(false);
    });
  }

  function fillSettings(s) {
    $('#sName').value = s.businessName;
    $('#sMaxSelf').value = s.maxSelfQty;
    $('#sMaxGift').value = s.maxGiftQty;
    $('#sMinutes').value = s.voucherMinutes;
    $('#sPickup').value = s.pickupDays;
    $('#sOpen').checked = s.boothOpen;
    $('#sOnline').checked = s.onlinePayments;
  }

  async function refresh() {
    render(await api('/api/admin/overview'));
    // The money numbers refresh every 30 seconds while the today tab is open.
    if (can.money && !document.querySelector('[data-panel="today"]').classList.contains('hidden')) PPMoney.today().catch(() => {});
  }

  /* ---------- RECEIPTS ---------- */
  let receiptOpen = null; // receipt number shown in full

  const HOW = { cash: 'cash', booth: 'card at booth (QR)', tap: 'tap' };
  const STATUS_PILL = { refunded: ['ref', 'refunded'], cancelled: ['ref', 'cancelled'], waiting: ['wait', 'waiting'] };

  async function loadReceipts() {
    const q = $('#receiptQuery').value.trim();
    const d = await api(`/api/admin/receipts${q ? `?q=${encodeURIComponent(q)}` : ''}`);
    const rows = [];
    for (const r of d.receipts) {
      const open = r.no === receiptOpen;
      rows.push(
        el(
          'tr',
          { class: open ? 'open' : '' },
          el('td', {}, el('span', { class: 'mono rno', text: r.receipt })),
          el('td', { text: dateTime(r.paidAt) }),
          el('td', { text: r.channel === 'online' ? 'online' : `${HOW[r.channel] || r.channel}${r.cashier ? ` · ${r.cashier.split(' ')[0]}` : ''}` }),
          el('td', { text: r.what }),
          el(
            'td',
            {},
            el('b', { text: money(r.amountCents, d.currency) }),
            STATUS_PILL[r.status] ? el('span', { class: `pill ${STATUS_PILL[r.status][0]}`, text: STATUS_PILL[r.status][1] }) : null,
            r.tapDiffCents ? el('span', { class: 'pill wait', text: `${money(Math.abs(r.tapDiffCents), d.currency)} ${r.tapDiffCents < 0 ? 'short' : 'over'}` }) : null,
            r.splitCashCents ? el('span', { class: 'pill split', text: `split · ${money(r.splitCashCents, d.currency)} cash` }) : null,
          ),
          el('td', {}, ...giftPills(r)),
          el('td', {}, el('button', { type: 'button', class: 'btn small', text: open ? 'close' : 'view', onclick: () => toggleReceipt(r.no) })),
        ),
      );
      if (open) rows.push(el('tr', { class: 'receipt-detail-row' }, el('td', { colspan: '7', id: 'receiptDetail' }, el('p', { class: 'small muted', text: 'loading…' }))));
    }
    if (!rows.length) rows.push(el('tr', {}, el('td', { colspan: '7', class: 'muted', text: q ? `no receipt matches "${q}".` : 'no sales yet.' })));
    $('#receipts').replaceChildren(...rows);
    if (receiptOpen && $('#receiptDetail')) showReceipt(receiptOpen).catch((err) => toast(err.message, 'bad'));
    $('#tapCheck').classList.toggle('hidden', !d.tapToCheck);
    if (d.tapToCheck) loadTapCheck().catch((err) => toast(err.message, 'bad'));
  }

  /* ---------- TAP-PAYMENTS-TO-CHECK ---------- */
  // Tap payments that didn't match a sale on their own. The owner or an
  // admin links each one to its sale, or sets it aside.
  async function loadTapCheck() {
    const d = await api('/api/admin/tap-payments');
    $('#tapCount').textContent = d.payments.length;
    $('#tapCheck').classList.toggle('hidden', !d.payments.length);
    $('#tapList').replaceChildren(...d.payments.map((p) => tapRow(p, d)));
  }

  function tapRow(p, d) {
    const cur = d.currency;
    const sales = p.sales;
    const sale = () => sales.find((x) => x.id === (pick ? pick.value : '')) || null;
    const saleText = (s) =>
      `R-${s.receiptNo} · ${money(s.amountCents, cur)}${s.splitCashCents ? ` (${money(s.splitCashCents, cur)} cash, card ${money(s.cardCents, cur)})` : ''} · ${s.what || 'nothing'} · ${s.cashier ? `${s.cashier.split(' ')[0]} · ` : ''}${time(s.at)} · ${s.status}`;
    const pick = sales.length
      ? el('select', { class: 'tap-pick', 'aria-label': 'which sale' }, ...sales.map((s) => el('option', { value: s.id, text: saleText(s) })))
      : null;

    // The difference with the sale picked, and the button that fits it.
    const diffTag = el('span', { class: 'tap-diff hidden' });
    const go = el('button', { type: 'button', class: 'btn small' });
    const ask = el('div', { class: 'tap-confirm hidden' });
    const intro = el('span');
    function refresh() {
      const s = sale();
      ask.classList.add('hidden');
      if (!s) return;
      const diff = p.amountCents - s.cardCents;
      diffTag.classList.toggle('hidden', !diff);
      diffTag.className = `tap-diff ${diff < 0 ? 'less' : 'more'}${diff ? '' : ' hidden'}`;
      diffTag.textContent = diff ? `card paid ${money(Math.abs(diff), cur)} ${diff < 0 ? 'less' : 'more'} than the sale` : '';
      go.textContent = diff ? 'confirm anyway' : 'link';
      go.classList.toggle('ink', !!diff);
      if (s.named && diff) intro.textContent = `the note names R-${s.receiptNo}, but the amounts are different:`;
      else if (s.named) intro.textContent = `the note names R-${s.receiptNo}:`;
      else if (sales.length === 1) intro.textContent = p.note ? `the note doesn't name a waiting sale. closest sale:` : 'no note. closest sale:';
      else intro.textContent = `${p.note ? "the note doesn't name a waiting sale" : 'no note'}. pick the sale it was for (closest first, any amount):`;
    }
    if (pick) pick.addEventListener('change', refresh);

    // What linking does to this sale, in its own words: only the stock and
    // the pool it touches.
    function effects(s) {
      const out = [];
      const items = [];
      if (s.selfQty) items.push(`${s.selfQty} ${s.selfQty === 1 ? 'patty' : 'patties'} for the buyer`);
      for (const x of s.drinks || []) items.push(`${x.qty} ${x.name}`);
      const one = items.length === 1 && /^1 /.test(items[0]);
      if (items.length) out.push(`${items.join(', ')} ${one ? 'comes' : 'come'} off stock.`);
      if (s.giftQty) out.push(`${s.giftQty} ${s.giftQty === 1 ? 'patty goes' : 'patties go'} into the pool.`);
      return out;
    }

    const act = async (path, body, done) => {
      try {
        await api(`/api/admin/tap-payments/${encodeURIComponent(p.id)}/${path}`, { method: 'POST', body });
        toast(done);
        loadReceipts().catch(() => {});
      } catch (err) {
        toast(err.message, 'bad');
      }
    };

    // Same amount: a quick yes. Different amount: the check, with a reason.
    go.addEventListener('click', () => {
      const s = sale();
      if (!s) return;
      const diff = p.amountCents - s.cardCents;
      if (!diff) {
        if (!confirm([`Put this ${money(p.amountCents, cur)} payment on R-${s.receiptNo}?`, `R-${s.receiptNo} becomes paid by tap.`, ...effects(s)].join('\n'))) return;
        act('link', { orderId: s.id }, `linked to R-${s.receiptNo}`);
        return;
      }
      const why = el('input', { class: 'tap-why', maxlength: '160', placeholder: 'e.g. cashier typed $18.00 in the stripe app' });
      const yes = el('button', { type: 'button', class: 'btn small ink' });
      // Card paid less: was the rest paid in cash (a split), or was it short?
      let restCash = diff < 0;
      const rest = money(-diff, cur);
      const choice = (on, title, sub) => {
        const b = el('button', { type: 'button', class: `tap-choice${on ? ' on' : ''}`, 'aria-pressed': String(on) }, el('span', { class: 'tap-dot', 'aria-hidden': 'true' }), el('span', {}, el('b', { text: title }), el('br'), el('span', { class: 'small muted', text: sub })));
        return b;
      };
      const cashChoice = choice(true, 'the rest was paid in cash', `R-${s.receiptNo} stays ${money(s.amountCents, cur)}: ${money(p.amountCents, cur)} card + ${money(-diff + (s.splitCashCents || 0), cur)} cash. money taken in counts all of it.`);
      const shortChoice = choice(false, 'the card was short (nothing else paid)', `R-${s.receiptNo} becomes ${money(s.amountCents + diff, cur)}, with "card paid ${rest} less than the sale".`);
      const setYes = () => {
        yes.textContent = restCash ? `yes, confirm R-${s.receiptNo}: ${money(p.amountCents, cur)} card + ${money(-diff + (s.splitCashCents || 0), cur)} cash` : `yes, confirm R-${s.receiptNo} at ${money(s.amountCents + diff, cur)}`;
        cashChoice.classList.toggle('on', restCash);
        shortChoice.classList.toggle('on', !restCash);
        cashChoice.setAttribute('aria-pressed', String(restCash));
        shortChoice.setAttribute('aria-pressed', String(!restCash));
        effectsList.replaceChildren(...lines().map((e) => el('li', { text: e })));
      };
      cashChoice.addEventListener('click', () => { restCash = true; setYes(); });
      shortChoice.addEventListener('click', () => { restCash = false; setYes(); });
      const lines = () => [
        `R-${s.receiptNo} becomes paid by card (tap)${p.stripeReceiptNo ? `, with stripe receipt #${p.stripeReceiptNo} saved on it` : ', with this stripe payment saved on it'}.`,
        ...effects(s),
        restCash ? `money taken in counts ${money(s.amountCents, cur)}: ${money(p.amountCents, cur)} by card and ${money(-diff + (s.splitCashCents || 0), cur)} in cash.` : `money taken in counts ${money(s.amountCents + diff, cur)}, what was actually paid.`,
        restCash ? `the receipt shows both: paid by card ${money(p.amountCents, cur)}, paid in cash ${money(-diff + (s.splitCashCents || 0), cur)}.` : `the receipt shows the difference: card paid ${money(Math.abs(diff), cur)} ${diff < 0 ? 'less' : 'more'} than the sale.`,
      ];
      const effectsList = el('ul');
      yes.addEventListener('click', () =>
        act('link', { orderId: s.id, anyway: true, why: why.value, restCash: diff < 0 && restCash }, restCash ? `confirmed R-${s.receiptNo}: card + cash` : `confirmed R-${s.receiptNo} at ${money(s.amountCents + diff, cur)}`),
      );
      const no = el('button', { type: 'button', class: 'btn small ghost', text: 'cancel', onclick: () => ask.classList.add('hidden') });
      if (diff > 0) restCash = false;
      ask.replaceChildren(
        el('b', { class: 'tap-confirm-title', text: diff < 0 ? `put this ${money(p.amountCents, cur)} stripe payment on R-${s.receiptNo}. what happened to the other ${rest}?` : `put this ${money(p.amountCents, cur)} stripe payment on R-${s.receiptNo}?` }),
        diff < 0 ? el('div', { class: 'tap-choices' }, cashChoice, shortChoice) : null,
        effectsList,
        el('label', { class: 'small' }, el('b', { text: 'why the difference? ' }), el('span', { class: 'muted', text: '(optional, shows on the receipt)' })),
        why,
        el('div', { class: 'row' }, yes, no),
      );
      setYes();
      ask.classList.remove('hidden');
      why.focus();
    });

    const stripeLine = el(
      'span',
      { class: 'tap-stripe' },
      'stripe ',
      p.stripeReceiptNo ? el('span', {}, 'receipt ', el('b', { class: 'mono', text: `#${p.stripeReceiptNo}` })) : el('span', {}, 'payment ', el('b', { class: 'mono', text: `…${p.id.slice(-8)}` })),
      ` · succeeded ${time(p.paidAt)}`,
    );
    const noteText = p.note ? el('span', {}, el('span', { class: 'mono', text: p.note }), p.noteNames && !/r/i.test(p.note) ? el('span', { class: 'muted', text: ` (read as R-${p.noteNames})` }) : null) : 'none';

    const row = el(
      'div',
      { class: 'tap-row' },
      el(
        'div',
        {},
        el('b', { class: 'tap-amount', text: money(p.amountCents, cur) }),
        el('span', { class: 'small muted', text: `${dateTime(p.paidAt)}${p.card ? ` · ${p.card}` : ''} · tap` }),
        el('span', { class: 'small muted' }, 'note: ', noteText),
        stripeLine,
      ),
      el(
        'div',
        { class: 'small stack-tight' },
        sales.length ? intro : el('span', { text: `no unpaid tap sale near that time. if it wasn't a patty pay sale, set it aside.` }),
        pick,
        diffTag,
      ),
      d.canDecide
        ? el(
            'div',
            { class: 'stack tap-actions' },
            pick ? go : null,
            el('button', { type: 'button', class: 'btn small ghost', text: 'not a patty pay sale', onclick: () => {
              if (confirm("Set this payment aside? It stays in Stripe; it just won't be on a receipt.")) act('ignore', {}, 'set aside');
            } }),
          )
        : el('span', { class: 'small muted', text: 'the owner or an admin links these.' }),
      ask,
    );
    refresh();
    return row;
  }

  function giftPills(r) {
    if (!r.giftQty) return [el('span', { class: 'small muted', text: 'no gifts' })];
    const g = r.gifts;
    return [
      g.given ? el('span', { class: 'pill give', text: `${g.given} given` }) : null,
      g.held ? el('span', { class: 'pill wait', text: `${g.held} held` }) : null,
      g.waiting ? el('span', { class: 'pill wait', text: `${g.waiting} waiting` }) : null,
      g.takenBack ? el('span', { class: 'pill ref', text: `${g.takenBack} taken back` }) : null,
    ].filter(Boolean);
  }

  function toggleReceipt(no) {
    receiptOpen = receiptOpen === no ? null : no;
    loadReceipts().catch((err) => toast(err.message, 'bad'));
  }

  // One receipt in full, and where each gifted patty went.
  async function showReceipt(no) {
    const r = await api(`/api/admin/receipts/${no}`);
    const cur = r.currency;
    const meta = [];
    if (r.status === 'waiting' || r.status === 'cancelled') {
      meta.push(el('b', { text: `tap to pay${r.cashier ? ` · ${r.cashier}` : ''}` }));
      meta.push(el('span', { class: r.status === 'cancelled' ? 'bad-text' : '', text: r.status === 'cancelled' ? 'cancelled: not paid. nothing was charged, and nothing left stock.' : 'waiting for the tap payment.' }));
    } else if (r.channel !== 'cash') {
      const via = { booth: 'paid by card at the booth (scan to pay)', tap: 'paid by tap (stripe terminal app)' }[r.channel];
      meta.push(el('b', { text: via ? `${via}${r.cashier ? ` · ${r.cashier}` : ''}` : 'paid by card through stripe' }));
      if (r.tapMatch) meta.push(el('span', { text: { note: 'matched by the receipt number in the note', amount: 'matched by the amount (no note)', manual: 'linked by hand on the receipts tab', confirmed: 'confirmed by hand with a different amount' }[r.tapMatch] }));
      if (r.split && r.split.by) {
        meta.push(el('span', { class: 'receipt-diff-note', text: `rest marked as cash by ${r.split.by}${r.split.at ? `, ${dateTime(r.split.at)}` : ''}${r.split.note ? `: "${r.split.note}"` : ''}` }));
      }
      if (r.tapDiff) {
        const who = r.tapDiff.by ? `confirmed by ${r.tapDiff.by}` : 'confirmed';
        meta.push(el('span', { class: 'receipt-diff-note', text: `${who}${r.tapDiff.at ? `, ${dateTime(r.tapDiff.at)}` : ''}${r.tapDiff.note ? `: "${r.tapDiff.note}"` : ''}` }));
      }
      meta.push(el('span', {}, 'stripe receipt number: ', r.stripe.receiptNo ? el('span', { class: 'mono', text: r.stripe.receiptNo }) : 'not given by stripe yet'));
      const link = r.stripe.url ? el('a', { href: r.stripe.url, target: '_blank', rel: 'noopener', text: "view stripe's receipt ↗" }) : null;
      meta.push(el('span', {}, link, link && r.email ? ' · ' : '', r.email ? `emailed by stripe to ${r.email}` : ''));
      if (r.pickup) {
        const p = r.pickup;
        const status = p.status === 'redeemed' ? `picked up ${dateTime(p.at)}${p.by ? ` by ${p.by.split(' ')[0]}` : ''}` : p.status === 'pending' ? `not picked up yet · good until ${dateTime(p.until)}` : p.status;
        meta.push(el('span', {}, 'pickup code ', el('span', { class: 'mono', text: p.code }), ` · ${status}`));
      }
    } else {
      meta.push(el('b', { text: `paid in cash${r.cashier ? ` · ${r.cashier}` : ''}` }));
      meta.push(el('span', { text: !r.email ? 'no receipt email' : r.receiptSentAt ? `receipt emailed to ${r.email}` : `receipt email to ${r.email} didn't send` }));
    }
    if (r.status === 'refunded') meta.push(el('span', { class: 'bad-text', text: `refunded ${dateTime(r.refundedAt)}` }));

    const left = el(
      'div',
      { class: 'stack' },
      el('div', { class: 'receipt-head' }, el('b', {}, 'receipt ', el('span', { class: 'mono rno', text: r.receipt })), el('span', { class: 'small muted', text: dateTime(r.paidAt) })),
      el(
        'div',
        {},
        ...r.lines.map((l) => el('div', { class: `receipt-line${l.diff ? ' diff' : ''}` }, el('span', { text: l.label }), el('span', { text: l.cents < 0 ? `−${money(-l.cents, cur)}` : money(l.cents, cur) }))),
        el('div', { class: 'receipt-line total' }, el('span', { text: 'total' }), el('span', { text: money(r.amountCents, cur) })),
        ...(r.split
          ? [
              el('div', { class: 'receipt-line pay' }, el('span', { text: `paid by card (${r.channel === 'booth' ? 'scan to pay' : 'tap'})` }), el('span', { text: money(r.split.cardCents, cur) })),
              el('div', { class: 'receipt-line pay' }, el('span', { text: 'paid in cash' }), el('span', { text: money(r.split.cashCents, cur) })),
            ]
          : []),
        ...(r.cashCents !== null && r.cashCents !== undefined
          ? [
              el('div', { class: 'receipt-line' }, el('span', { text: 'cash received' }), el('span', { text: money(r.cashCents, cur) })),
              el('div', { class: 'receipt-line' }, el('span', { text: 'change given' }), el('span', { text: money(r.changeCents, cur) })),
            ]
          : []),
      ),
      el('div', { class: 'receipt-meta small' }, ...meta),
    );

    const right = r.gifts.length
      ? el(
          'div',
          { class: 'stack' },
          el('b', { class: 'display', text: `where the ${r.gifts.length === 1 ? 'gifted patty' : `${r.gifts.length} gifted patties`} went` }),
          el('ul', { class: 'gift-trail' }, ...r.gifts.map(giftLine)),
          el('p', { class: 'small muted', text: 'gifts are given out in the order they were bought, so each free patty links to exactly one receipt.' }),
        )
      : el('p', { class: 'small muted', text: 'no gifts on this receipt.' });

    const box = $('#receiptDetail');
    if (box) box.replaceChildren(el('div', { class: 'receipt-detail' }, left, right));
  }

  function giftLine(g) {
    const who = (x) => (x ? x.split(' ')[0] : null);
    const titles = { given: 'given out', held: 'held by an open free code', waiting: 'waiting in the pool', 'taken back': 'taken back by the refund' };
    let text = '';
    if (g.state === 'given') {
      text = [`free code ${g.code}`, g.email ? `claimed by ${g.email}` : null, dateTime(g.at), g.by ? `handed over by ${who(g.by)}` : null, g.sentBy ? `code emailed by ${who(g.sentBy)}` : null]
        .filter(Boolean)
        .join(' · ');
    } else if (g.state === 'held') {
      text = [`free code ${g.code}`, g.email ? `claimed by ${g.email}` : null, `good until ${dateTime(g.until)}`, g.sentBy ? `code emailed by ${who(g.sentBy)}` : null].filter(Boolean).join(' · ');
    } else if (g.state === 'waiting') {
      text = 'it goes to the next free claim once the earlier gifts are given out.';
    } else {
      text = 'it came out of the pool when the order was refunded.';
    }
    return el(
      'li',
      {},
      el('span', { class: `dot ${g.state === 'given' ? 'given' : g.state === 'taken back' ? 'gone' : ''}` }),
      el('span', {}, el('b', { text: `${g.n} patty · ${titles[g.state]}` }), el('br'), el('span', { class: 'small muted', text })),
    );
  }

  let searchTimer;
  $('#receiptQuery').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => loadReceipts().catch((err) => toast(err.message, 'bad')), 300);
  });
  $('#receiptSearch').addEventListener('submit', (e) => {
    e.preventDefault();
    loadReceipts().catch((err) => toast(err.message, 'bad'));
  });

  /* ---------- SETTINGS ---------- */
  $('#settingsForm').addEventListener('input', () => (formDirty = true));
  $('#settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const num = (id) => Number($(id).value);
    try {
      await api('/api/admin/settings', {
        method: 'PATCH',
        body: {
          businessName: $('#sName').value,
          maxSelfQty: num('#sMaxSelf'),
          maxGiftQty: num('#sMaxGift'),
          voucherMinutes: num('#sMinutes'),
          pickupDays: num('#sPickup'),
          boothOpen: $('#sOpen').checked,
          onlinePayments: $('#sOnline').checked,
        },
      });
      formDirty = false;
      toast('settings saved.', 'good');
      refresh().catch(() => {});
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  /* ---------- POOL ---------- */
  // Add or take out, then a whole number: phones' number keypads have no
  // minus key. The preview shows the pool before and after, and taking out
  // more than is free to take (patties held by open free codes stay) is
  // blocked before the tap.
  let way = 'add';

  function adjustCount() {
    const raw = $('#aQty').value.trim();
    return /^\d+$/.test(raw) ? Number(raw) : 0;
  }

  function updateAdjust() {
    if (!pool) return;
    const n = adjustCount();
    const canTake = Math.max(0, pool.patties - pool.held);
    const tooMany = way === 'out' && n > canTake;
    const preview = $('#aPreview');
    preview.classList.toggle('hidden', !n);
    preview.classList.toggle('out', way === 'out');
    preview.classList.toggle('bad', tooMany);
    if (n) {
      preview.textContent = tooMany
        ? `can't take out ${n}: ${canTake === pool.patties ? `there ${canTake === 1 ? 'is' : 'are'} only ${canTake} in the pool.` : `only ${canTake} can come out. ${pool.held} ${pool.held === 1 ? 'is' : 'are'} held by open free codes.`}`
        : `pool: ${pool.patties} → ${way === 'add' ? pool.patties + n : pool.patties - n}`;
    }
    $('#aGo').disabled = !n || tooMany;
    $('#aGo').textContent = !n
      ? way === 'add' ? 'add to the pool' : 'take out of the pool'
      : way === 'add' ? `add ${n} to the pool` : `take ${n} out of the pool`;
  }

  for (const b of document.querySelectorAll('.pool-way-btn')) {
    b.addEventListener('click', () => {
      way = b.dataset.way;
      for (const x of document.querySelectorAll('.pool-way-btn')) {
        x.classList.toggle('on', x === b);
        x.setAttribute('aria-pressed', String(x === b));
      }
      updateAdjust();
    });
  }
  $('#aQty').addEventListener('input', updateAdjust);

  $('#adjustForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const n = adjustCount();
    if (!n) return;
    const patties = way === 'add' ? n : -n;
    if (!confirm(way === 'add' ? `Add ${n} ${n === 1 ? 'patty' : 'patties'} to the pool?` : `Take ${n} ${n === 1 ? 'patty' : 'patties'} out of the pool?`)) return;
    try {
      const r = await api('/api/admin/adjust', { method: 'POST', body: { patties, note: $('#aNote').value } });
      toast(`done. the pool now has ${r.patties}.`, 'good');
      $('#aQty').value = '';
      $('#aNote').value = '';
      pool = { ...pool, patties: r.patties };
      updateAdjust();
      refresh().catch(() => {});
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  /* ---------- TEAM ---------- */
  const ROLE_ORDER = ['owner', 'developer', 'admin', 'cashier'];
  const nameOf = (u) => [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username;

  // A link the owner sends by hand when email isn't set up.
  function showLink(link, rule) {
    if (!link) {
      $('#linkBox').classList.add('hidden');
      return;
    }
    $('#linkValue').value = link;
    $('#linkRule').textContent = rule;
    $('#linkBox').classList.remove('hidden');
  }
  $('#linkCopy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('#linkValue').value);
      toast('link copied.', 'good');
    } catch {
      $('#linkValue').select();
    }
  });

  const smallBtn = (text, onclick) => el('button', { class: 'btn small', type: 'button', text, onclick });
  // Owner-only buttons, shown to the developer so they see the owner's screen.
  const lockedBtn = (text) => el('button', { class: 'btn small locked', type: 'button', disabled: true, title: 'owner only', text: `🔒 ${text}` });

  // "under account" on your own row; nothing to do there.
  function youNote() {
    return can.teamManage || can.teamSeeAll ? ' (you, edit under account)' : ' (you)';
  }

  // The note above the team: what this role can do here.
  function teamNote() {
    let text = '';
    if (can.teamSeeAll && !can.teamManage) {
      text = 'developer view: you see the same team screen as the owner. buttons marked 🔒 are owner only. you can send reset links.';
    } else if (!can.teamSeeAll) {
      text = 'you can delete cashiers here. adding people, editing, roles and pausing stay with the owner.';
    }
    $('#teamNote').textContent = text;
    $('#teamNote').classList.toggle('hidden', !text);
  }

  // Inline "delete X?" box, opened by the delete button.
  function deleteBox(u) {
    const box = el('div', { class: 'delete-confirm hidden', role: 'alertdialog', 'aria-label': `delete ${nameOf(u)}` });
    box.append(
      el('b', { class: 'delete-title', text: `delete ${nameOf(u)}?` }),
      el(
        'ul',
        {},
        el('li', { text: "they're signed out everywhere and can't sign in again." }),
        el('li', { text: 'their past sales and activity stay, still under their name.' }),
        el('li', {}, "this can't be undone. ", can.teamManage ? 'to stop them for a while instead, use pause.' : 'to stop them for a while instead, ask the owner to pause them.'),
      ),
      el(
        'div',
        { class: 'row' },
        el('button', {
          class: 'btn small danger-solid',
          type: 'button',
          text: 'yes, delete',
          onclick: async () => {
            try {
              await api(`/api/admin/users/${u.id}`, { method: 'DELETE' });
              toast(`${nameOf(u)} deleted.`, 'good');
            } catch (err) {
              toast(err.message, 'bad');
            }
            loadTeam();
          },
        }),
        smallBtn('keep them', () => box.classList.add('hidden')),
      ),
    );
    return box;
  }

  async function loadTeam() {
    const t = await api('/api/admin/team');
    inviteDays = t.inviteDays;
    for (const n of document.querySelectorAll('[data-invite-days]')) n.textContent = inviteDays;
    // Developer: the owner's screen, with owner-only buttons locked.
    const viewOnly = can.teamSeeAll && !can.teamManage;
    teamNote();
    lockAddForm(viewOnly);

    $('#users').replaceChildren(
      ...t.users.map((u) => {
        const actions = el('span', { class: 'row' });
        // Only the owner changes the owner's own account; the developer sees it locked.
        const ownerRow = u.role === 'owner' && me.role !== 'owner';
        // Inline edit form for name and email, opened by the "edit" button.
        const editForm = el('form', { class: 'edit-form hidden' });
        const delBox = u.canDelete ? deleteBox(u) : null;
        const openOnly = (box) => {
          const opening = box.classList.contains('hidden');
          for (const b of [editForm, delBox]) if (b) b.classList.add('hidden');
          box.classList.toggle('hidden', !opening);
          return opening;
        };
        if (can.teamManage && !u.you && !ownerRow) {
          const field = (label, value, type = 'text') => {
            const input = el('input', { type, value: value || '', maxlength: type === 'email' ? 190 : 40, required: true });
            return { input, wrap: el('label', { class: 'field' }, label, input) };
          };
          const f1 = field('first name', u.firstName);
          const f2 = field('last name', u.lastName);
          const f3 = field('email', u.email, 'email');
          editForm.append(
            el('div', { class: 'edit-grid' }, f1.wrap, f2.wrap, f3.wrap),
            el('p', { class: 'small muted', text: "username and role aren't changed here. a changed email is used for their next password reset link." }),
          );
          // Privileges: admins and developers can be allowed to change menu & stock.
          let privilege = null;
          if (u.role === 'admin') {
            privilege = el('input', { type: 'checkbox', class: 'switch-input', checked: u.canMenu, 'aria-describedby': `priv${u.id}` });
            editForm.append(
              el('b', { class: 'panel-title', text: 'privileges' }),
              el(
                'label',
                { class: 'privilege' },
                privilege,
                el(
                  'span',
                  {},
                  el('b', { text: 'menu & stock' }),
                  el('span', {
                    class: 'small muted block',
                    id: `priv${u.id}`,
                    text:
                      u.role === 'developer'
                        ? "for testing: lets your developer try out drinks, prices and stock. changes are real and marked testing in stock history. stays on until you turn it off."
                        : `add and edit drinks, change prices, update patty and drink stock. without it, ${u.firstName || 'they'} can see menu & stock but can't change anything.`,
                  }),
                ),
              ),
            );
          }
          editForm.append(el('div', { class: 'row' }, el('button', { class: 'btn small ink', type: 'submit', text: 'save' }), smallBtn('cancel', () => editForm.classList.add('hidden'))));
          editForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
              const body = { firstName: f1.input.value, lastName: f2.input.value, email: f3.input.value };
              if (privilege) body.canMenu = privilege.checked;
              await api(`/api/admin/users/${u.id}`, { method: 'PATCH', body });
              toast('saved.', 'good');
              loadTeam();
            } catch (err) {
              toast(err.message, 'bad');
            }
          });
          actions.append(
            smallBtn('edit', () => {
              if (openOnly(editForm)) f1.input.focus();
            }),
          );
        } else if ((viewOnly || ownerRow) && !u.you) {
          actions.append(lockedBtn('edit'));
        }
        if (can.teamManage && !u.you && !ownerRow) {
          // There is one owner, so "owner" is only offered on an owner's row (to step them down).
          const roles = ROLE_ORDER.filter((r) => r !== 'owner' || u.role === 'owner');
          const sel = el('select', { 'aria-label': `role for ${nameOf(u)}` }, ...roles.map((r) => el('option', { value: r, selected: r === u.role, text: r })));
          sel.addEventListener('change', async () => {
            if (!confirm(`Make ${nameOf(u)} ${/^[aeiou]/.test(sel.value) ? 'an' : 'a'} ${sel.value}? They'll be signed out and sign in again with the new access.`)) {
              sel.value = u.role;
              return;
            }
            try {
              await api(`/api/admin/users/${u.id}`, { method: 'PATCH', body: { role: sel.value } });
              toast('role changed.', 'good');
            } catch (err) {
              toast(err.message, 'bad');
            }
            loadTeam();
          });
          actions.append(sel);
        } else if ((viewOnly || ownerRow) && !u.you) {
          actions.append(lockedBtn('change role'));
        }
        if (can.resetLinks && u.active && !u.you) {
          actions.append(
            smallBtn('send reset link', async () => {
              try {
                const r = await api(`/api/admin/users/${u.id}/reset-link`, { method: 'POST' });
                if (r.emailed) toast(`reset link emailed to ${u.email}.`, 'good');
                else showLink(r.link, 'it works once and expires in 2 hours.');
              } catch (err) {
                toast(err.message, 'bad');
              }
            }),
          );
        }
        if (can.teamManage && !u.you && !ownerRow) {
          actions.append(
            smallBtn(u.active ? 'pause' : 'turn back on', async () => {
              if (u.active && !confirm(`Pause ${nameOf(u)}? They're signed out and can't sign in until you turn them back on.`)) return;
              try {
                await api(`/api/admin/users/${u.id}`, { method: 'PATCH', body: { active: !u.active } });
              } catch (err) {
                toast(err.message, 'bad');
              }
              loadTeam();
            }),
          );
        } else if ((viewOnly || ownerRow) && !u.you) {
          actions.append(lockedBtn('pause'));
        }
        if (delBox) {
          actions.append(el('button', { class: 'btn small danger', type: 'button', text: 'delete', onclick: () => openOnly(delBox) }));
        } else if ((viewOnly || ownerRow) && !u.you) {
          actions.append(lockedBtn('delete'));
        }
        const details = [u.email || 'no email yet', `username: ${u.username}`];
        if (u.mustChangePassword && can.teamSeeAll) details.push('starting password not changed yet');
        // Menu & stock privilege, shown on admin and developer rows.
        let privLine = null;
        if (can.teamSeeAll) {
          if (u.role === 'owner' || u.role === 'developer') privLine = el('span', { class: 'priv-line ok', text: `menu & stock: always, as ${u.role}` });
          else if (u.role === 'admin') {
            privLine = u.canMenu
              ? el('span', { class: 'priv-line ok', text: 'menu & stock: can edit' })
              : el('span', { class: 'priv-line', text: 'menu & stock: view only' });
          }
        }
        return el(
          'li',
          { class: 'wrap-actions' },
          el(
            'span',
            {},
            el('b', { text: nameOf(u) }),
            ` · ${u.role}${u.you ? youNote() : ''}${u.active ? '' : ' · paused'}`,
            el('span', { class: 'small muted block', text: details.join(' · ') }),
            privLine,
          ),
          actions,
          editForm,
          delBox,
        );
      }),
    );

    $('#invitesCard').classList.toggle('hidden', !t.invites.length);
    $('#invites').replaceChildren(
      ...t.invites.map((i) => {
        const actions = el('span', { class: 'row' });
        if (can.teamManage) {
          actions.append(
            smallBtn(i.expired ? 'send again' : 'resend', async () => {
              try {
                const r = await api(`/api/admin/invites/${i.id}/resend`, { method: 'POST' });
                if (r.emailed) toast(`new invite emailed to ${i.email}.`, 'good');
                else showLink(r.link, `it works once and expires in ${inviteDays} days.`);
              } catch (err) {
                toast(err.message, 'bad');
              }
              loadTeam();
            }),
            smallBtn(i.expired ? 'remove' : 'cancel', async () => {
              try {
                await api(`/api/admin/invites/${i.id}/cancel`, { method: 'POST' });
              } catch (err) {
                toast(err.message, 'bad');
              }
              loadTeam();
            }),
          );
        } else if (viewOnly) {
          actions.append(lockedBtn(i.expired ? 'send again' : 'resend'), lockedBtn(i.expired ? 'remove' : 'cancel'));
        }
        const when = i.expired ? `expired ${dateTime(i.expiresAt)}` : `sent ${dateTime(i.sentAt)} · expires ${dateTime(i.expiresAt)}`;
        return el(
          'li',
          { class: 'wrap-actions' },
          el('span', {}, el('b', { text: i.email }), ` · ${i.role}`, el('span', { class: `small block ${i.expired ? 'warn' : 'muted'}`, text: when })),
          actions,
        );
      }),
    );
  }

  // Add someone: switch between "set it up now" and "email an invite".
  let addLocked = false;
  function updateAddForm() {
    const invite = $('#addForm').how.value === 'invite';
    $('#createFields').classList.toggle('hidden', invite);
    $('#inviteRules').classList.toggle('hidden', !invite);
    $('#addGo').textContent = `${addLocked ? '🔒 ' : ''}${invite ? 'send invite' : 'create account'}`;
  }
  // The developer sees the form (to help the owner) but can't send it.
  function lockAddForm(locked) {
    addLocked = locked;
    $('#addGo').disabled = locked;
    $('#addGo').title = locked ? 'owner only' : '';
    $('#addLockedNote').classList.toggle('hidden', !locked);
    updateAddForm();
  }
  for (const r of document.querySelectorAll('#addForm input[name="how"]')) r.addEventListener('change', updateAddForm);

  $('#addForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = $('#addForm');
    const role = f.role.value;
    const emailValue = $('#nEmail').value.trim();
    showLink(null);
    try {
      if (f.how.value === 'invite') {
        const r = await api('/api/admin/invites', { method: 'POST', body: { email: emailValue, role } });
        if (r.emailed) toast(`invite emailed to ${emailValue}.`, 'good');
        else showLink(r.link, `it works once and expires in ${inviteDays} days.`);
      } else {
        await api('/api/admin/users', {
          method: 'POST',
          body: {
            role,
            email: emailValue,
            firstName: $('#nFirst').value,
            lastName: $('#nLast').value,
            username: $('#nUser').value,
            password: $('#nPass').value,
            mustChangePassword: $('#nMustChange').checked,
          },
        });
        toast('account created. tell them their username and starting password.', 'good');
      }
      for (const id of ['#nEmail', '#nFirst', '#nLast', '#nUser', '#nPass']) $(id).value = '';
      loadTeam();
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  $('#signoutAll').addEventListener('click', async () => {
    if (!confirm('Sign every account out on every device, including you?')) return;
    await api('/api/admin/signout-everyone', { method: 'POST' }).catch((err) => toast(err.message, 'bad'));
    location.reload();
  });

  /* ---------- SYSTEM ---------- */
  async function loadSystem() {
    const s = await api('/api/admin/system');
    const p = s.payments;
    const facts = [
      ['app version', `${s.app.version} · node ${s.app.node} · ${s.app.env}`],
      ['running for', `${s.app.uptimeMinutes} minutes`],
      ['stripe', p.mode ? `${p.mode} mode` : 'not connected (add STRIPE_SECRET_KEY)'],
      ['stripe webhook', p.webhookConfigured ? p.webhookUrl : 'STRIPE_WEBHOOK_SECRET is missing'],
      ['last webhook received', p.lastWebhook ? `${p.lastWebhook.type} · ${dateTime(p.lastWebhook.received_at)}` : 'none yet'],
      ['last online order', p.lastOnlineOrderAt ? dateTime(p.lastOnlineOrderAt) : 'none yet'],
      ['your address, as the server sees it', `${s.visitor.yourIp}${!s.visitor.looksLocal ? ' (good)' : s.app.env === 'production' ? ' (problem: check TRUST_PROXY)' : ' (this computer: fine when testing locally)'}`],
    ];
    $('#sysFacts').replaceChildren(...facts.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]));
    $('#sysEmail').textContent = s.email.configured
      ? `sending from ${s.email.from} through ${s.email.host}.`
      : 'not set up. invites and reset links show a link to copy instead. add SMTP_HOST, SMTP_USER, SMTP_PASSWORD and MAIL_FROM in cPanel.';
    $('#sysErrors').replaceChildren(
      ...(s.errors.length
        ? s.errors.map((e) => el('li', {}, el('span', { text: `${e.method || ''} ${e.path || ''} · ${e.message}` }), el('span', { class: 'muted', text: dateTime(e.at) })))
        : [el('li', { class: 'muted', text: 'none. all quiet.' })]),
    );
  }

  $('#testEmail').addEventListener('click', async () => {
    try {
      const r = await api('/api/admin/system/test-email', { method: 'POST' });
      toast(`test email sent to ${r.to}.`, 'good');
    } catch (err) {
      toast(err.message, 'bad');
    }
    loadSystem().catch(() => {});
  });

  /* ---------- START ---------- */
  async function boot() {
    const user = await PP.signedIn();
    // Cashiers don't have the dashboard: the register is their page.
    if (!user.can.dashboard) return location.replace('/register');
    me = user;
    can = user.can;
    applyAbilities();
    $('#who').textContent = `${user.name} · ${user.role}`;
    menu = PP.menu(user, 'admin');
    account = PP.accountForms(user, (fresh) => {
      me = { ...me, ...fresh };
      $('#who').textContent = `${fresh.name} · ${fresh.role}`;
      refresh().catch(() => {});
    });
    $('#dash').classList.remove('hidden');
    showTab(tabFromHash());
    if (started) return;
    started = true;
    poll(async () => {
      try {
        await refresh();
      } catch (err) {
        if (err.status === 401) location.replace(`/login?next=${encodeURIComponent('/admin' + location.hash)}`);
        throw err;
      }
    }, 10000);
  }

  boot().catch(() => toast('Having trouble connecting.', 'bad'));
})();
