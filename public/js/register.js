/* -----------------------------------------------------------------------
  REGISTER
  ------------------------------------------------------------------------ */
(function () {
  'use strict';

  const { $, el, api, money, toast, poll, stepper, plural, time, activityLine } = PP;
  const EMAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  let state = null;
  const cashDrinks = new Map(); // drink id -> how many in this sale
  let started = false;
  let payBy = 'cash'; // 'cash', 'card' (scan to pay), 'tap' (tap to pay) or 'split'
  let splitBy = 'tap'; // split purchase: the card part by 'tap' or 'card' (scan to pay)
  let lastMode = 'qr'; // which card sale the paid / not paid screens are for

  // Patties for the customer + for the pool can't go past the patties left.
  let capping = false;
  function cap() {
    if (!state || capping) return;
    capping = true;
    const left = state.pattiesLeft === null ? Infinity : state.pattiesLeft;
    cashSelf.setMax(Math.max(0, Math.min(50, left - cashGift.value)));
    cashGift.setMax(Math.max(0, Math.min(50, left - cashSelf.value)));
    capping = false;
  }
  const changed = () => {
    cap();
    if (state) renderDrinks(state);
    updateCash();
  };
  const cashSelf = stepper($('#cashSelf'), { min: 0, max: 50, value: 0, onChange: changed });
  const cashGift = stepper($('#cashGift'), { min: 0, max: 50, value: 0, onChange: changed });

  const chosen = () => (state ? state.drinks.filter((d) => cashDrinks.get(d.id) > 0).map((d) => ({ ...d, qty: cashDrinks.get(d.id) })) : []);
  const drinkName = (d) => `${d.brand} ${d.flavour}`;

  // "1 for them + 1 for the pool + 2 Coca-Cola Classic"
  function saleWhat(selfQty, giftQty, drinks) {
    const parts = [];
    if (selfQty) parts.push(`${selfQty} for them`);
    if (giftQty) parts.push(`${giftQty} for the pool`);
    for (const d of drinks) parts.push(`${d.qty} ${d.name || drinkName(d)}`);
    return parts.join(' + ');
  }

  // What to hand over: the customer's patties and drinks, not the pool's.
  function handOver(selfQty, drinks) {
    return [selfQty ? plural(selfQty, 'patty', 'patties') : '', ...drinks.map((d) => `${d.qty} ${d.name || drinkName(d)}`)].filter(Boolean).join(' + ');
  }

  /* ---------- OFFERS ---------- */
  // The offer this sale gets (one at most, the bigger saving), worked out
  // the same way the server does. Patties for the pool never count.
  function deal() {
    if (!state || !state.offers || !state.offers.length) return { offer: null, savingCents: 0, free: {}, hint: null };
    return PPOffers.evaluate(state.offers, { selfQty: cashSelf.value, drinks: chosen().map((d) => ({ id: d.id, qty: d.qty })) }, { pattyCents: state.priceCents, drinks: state.drinks });
  }

  // Drinks a free drink offer covers, once the customer has enough patties.
  function freeDrinkIds() {
    // Still free to pick, or already free in this sale.
    // Every offer with a free drink still to pick, not only the one named.
    const d = deal();
    return new Set([...(d.pickable || []), ...Object.keys(d.free).map(Number)]);
  }

  function renderOffer(d) {
    const box = $('#offerBox');
    const on = Boolean(d.offer || d.hint);
    box.classList.toggle('hidden', !on);
    if (!on) return;
    box.classList.toggle('hint', !d.offer || Boolean(d.hint));
    if (d.offer && !d.hint) {
      $('#offerTitle').textContent = `${d.offer.name} ✓`;
      const free = Object.entries(d.free).map(([id, n]) => {
        const x = state.drinks.find((y) => y.id === Number(id));
        return `${n} ${x ? drinkName(x) : 'drink'}`;
      });
      $('#offerText').textContent =
        d.offer.kind === 'case'
          ? `${plural(d.offer.times, 'whole case', 'whole cases')} at the case price · −${money(d.savingCents, state.currency)} on this sale.`
          : d.offer.kind === 'price'
            ? `${plural(d.offer.times * d.offer.patties, 'patty', 'patties')} at the offer price · −${money(d.savingCents, state.currency)} on this sale.`
            : `${free.join(' + ')} free · −${money(d.savingCents, state.currency)}. hand it over with the patties.`;
    } else if (d.offer && d.hint) {
      $('#offerTitle').textContent = `${d.offer.name} is on (−${money(d.savingCents, state.currency)}). a free drink saves more`;
      $('#offerText').textContent = `${d.hint.name}: the drinks tagged "free" are in the offer. if they pick one, it takes over. they don't have to take one.`;
    } else {
      $('#offerTitle').textContent = `${d.hint.name}: they get ${d.hint.left === 1 ? 'a free drink' : `${d.hint.left} free drinks`}`;
      $('#offerText').textContent = 'the drinks tagged "free" are in the offer. tap one to add it: it goes on the sale for $0.00. ask "which drink would you like with it?" they don\'t have to take one.';
    }
  }

  /* ---------- SALE ---------- */
  function updateCash() {
    if (!state) return;
    const n = cashSelf.value + cashGift.value;
    const drinks = chosen();
    const d = deal();
    const total = n * state.priceCents + drinks.reduce((sum, x) => sum + x.qty * x.priceCents, 0) - d.savingCents;
    renderOffer(d);
    const what = saleWhat(cashSelf.value, cashGift.value, drinks);
    $('#cashSummary').textContent = what ? `${what}${d.offer ? ` · offer: ${d.offer.name} −${money(d.savingCents, state.currency)}` : ''}` : 'add a patty or a drink';
    $('#cashTotal').textContent = money(total, state.currency);
    $('#cashTotal').dataset.cents = String(total);
    const email = payBy === 'cash' ? $('#cashEmail').value.trim() : '';
    const empty = n < 1 && !drinks.length;
    if (payBy === 'split') return updateSplit(total, empty);
    $('#cashTotal').dataset.due = String(total);
    const c = renderChange(total, empty);
    $('#cashGo').disabled = empty || (email !== '' && !EMAIL_OK.test(email)) || (payBy === 'cash' && c.short);
    if (payBy === 'cash') $('#cashGo').textContent = c.change !== null && c.change > 0 ? `record cash sale · give ${money(c.change, state.currency)} back` : 'record cash sale';
  }

  /* ---------- SPLIT ---------- */
  // Part cash, the rest by card. The cash part leaves at least a cent for
  // the card; change works on the cash part.
  const splitCash = () => {
    const v = $('#splitCash').value.trim();
    const n = Math.round(parseFloat(v.replace(/[^0-9.]/g, '')) * 100);
    return v && Number.isFinite(n) ? n : 0;
  };
  function updateSplit(total, empty) {
    const cash = splitCash();
    const ok = !empty && cash > 0 && cash < total;
    const card = ok ? total - cash : 0;
    $('#splitCashShow').textContent = money(ok ? cash : 0, state.currency);
    $('#splitCardShow').textContent = money(card, state.currency);
    $('#splitCardBy').textContent = splitBy === 'tap' ? 'card (tap)' : 'card (scan QR)';
    $('#cashTotal').dataset.due = String(ok ? cash : 0);
    const c = renderChange(ok ? cash : 0, !ok);
    $('#cashGo').disabled = !ok || c.short;
    if (!ok) {
      $('#cashGo').textContent = empty ? 'split · cash + card' : cash >= total ? `cash part must be less than ${money(total, state.currency)}` : 'type the cash part';
      return;
    }
    const then = splitBy === 'tap' ? `tap ${money(card, state.currency)}` : `QR for ${money(card, state.currency)}`;
    const back = c.change ? ` (give ${money(c.change, state.currency)} back)` : '';
    $('#cashGo').textContent = `take ${money(cash, state.currency)} cash${back}, then ${then}`;
  }
  $('#splitCash').addEventListener('input', updateCash);
  for (const b of document.querySelectorAll('[data-split]')) {
    b.addEventListener('click', () => {
      splitBy = b.dataset.split;
      for (const x of document.querySelectorAll('[data-split]')) {
        x.classList.toggle('sel', x === b);
        x.setAttribute('aria-pressed', String(x === b));
      }
      updateCash();
    });
  }
  $('#cashEmail').addEventListener('input', updateCash);

  /* ---------- CASH-RECEIVED ---------- */
  // Optional: what they hand over, and the change to give back.
  const cashCents = () => {
    const v = $('#cashIn').value.trim();
    if (!v) return null;
    const n = Math.round(parseFloat(v.replace(/[^0-9.]/g, '')) * 100);
    return Number.isFinite(n) ? n : null;
  };
  function renderChange(total, empty) {
    const box = $('#cashChange');
    const got = cashCents();
    if (got === null || empty) {
      box.className = 'cash-change none';
      box.textContent = 'type what they hand you to see the change';
      return { change: null, short: false };
    }
    if (got < total) {
      box.className = 'cash-change short';
      box.textContent = `not enough: ${money(total - got, state.currency)} short`;
      return { change: null, short: true };
    }
    box.className = 'cash-change ok';
    box.replaceChildren(el('span', { text: got === total ? 'exact: no change' : 'give back' }), el('b', { text: got === total ? '' : money(got - total, state.currency) }));
    return { change: got - total, short: false };
  }
  $('#cashIn').addEventListener('input', updateCash);
  for (const b of document.querySelectorAll('#cashQuick [data-cash]')) {
    b.addEventListener('click', () => {
      const total = Number(($('#cashTotal').dataset.due) || 0);
      $('#cashIn').value = b.dataset.cash === 'exact' ? (total / 100).toFixed(2) : (Number(b.dataset.cash) / 100).toFixed(2);
      updateCash();
    });
  }

  /* ---------- PAY-BY ---------- */
  // Cash or scan QR. The receipt email box is for cash only: for a card,
  // Stripe asks for their email on their phone.
  function setPayBy(how) {
    payBy = state && state.canScanToPay ? how : 'cash';
    for (const b of document.querySelectorAll('.pay-option')) {
      const on = b.dataset.pay === payBy;
      b.classList.toggle('sel', on);
      b.setAttribute('aria-pressed', String(on));
    }
    $('#receiptEmail').classList.toggle('hidden', !(state && state.canEmail) || payBy !== 'cash');
    $('#cashReceived').classList.toggle('hidden', payBy !== 'cash' && payBy !== 'split');
    $('#cashInLabel').textContent = payBy === 'split' ? 'cash handed over' : 'cash received';
    $('#splitBox').classList.toggle('hidden', payBy !== 'split');
    $('#cardNote').classList.toggle('hidden', !(payBy === 'card' || (payBy === 'split' && splitBy === 'card')));
    $('#tapNote').classList.toggle('hidden', !(payBy === 'tap' || (payBy === 'split' && splitBy === 'tap')));
    $('#cashGo').textContent = { card: 'show QR code', tap: 'start tap to pay' }[payBy] || 'record cash sale';
    updateCash();
  }
  for (const b of document.querySelectorAll('.pay-option')) b.addEventListener('click', () => setPayBy(b.dataset.pay));

  function resetSale() {
    cashSelf.set(0);
    cashGift.set(0);
    cashDrinks.clear();
    $('#cashEmail').value = '';
    $('#cashIn').value = '';
    $('#splitCash').value = '';
    if (state) renderDrinks(state);
    setPayBy('cash');
  }

  /* ---------- DRINKS ---------- */
  // One button per drink: tap to add one, tap the red number to take one off.
  // Drinks a case deal covers, and their case size.
  function caseSizes(s) {
    const out = new Map();
    for (const o of (s && s.offers) || []) if (o.kind === 'case') for (const c of o.cases || []) if (!out.has(c.id)) out.set(c.id, c.size);
    return out;
  }

  function renderDrinks(s) {
    $('#drinkArea').classList.toggle('hidden', !s.drinks.length);
    const cases = caseSizes(s);
    for (const id of [...cashDrinks.keys()]) {
      const d = s.drinks.find((x) => x.id === id);
      if (!d || d.soldOut) cashDrinks.delete(id);
      else if (cashDrinks.get(id) > d.stock) cashDrinks.set(id, d.stock);
    }
    const free = freeDrinkIds();
    $('#drinkTiles').replaceChildren(
      ...s.drinks.map((d) => {
        const n = cashDrinks.get(d.id) || 0;
        const tile = el(
          'button',
          {
            type: 'button',
            class: `drink-tile${n ? ' sel' : ''}${d.soldOut ? ' out' : ''}`,
            disabled: d.soldOut,
            'aria-label': `add one ${drinkName(d)}`,
            onclick: () => {
              if (n >= Math.min(cases.has(d.id) ? cases.get(d.id) * 5 : 10, d.stock)) return toast(n >= d.stock ? `only ${d.stock} ${drinkName(d)} in stock.` : 'that\'s the most for one sale.', 'bad');
              cashDrinks.set(d.id, n + 1);
              renderDrinks(state);
              updateCash();
            },
          },
          el('b', { text: drinkName(d) }),
          el(
            'span',
            {},
            money(d.priceCents, s.currency),
            free.has(d.id) && !d.soldOut ? el('span', { class: 'free-tag', text: 'free' }) : '',
            ' · ',
            el('span', { class: 'left', text: d.soldOut ? 'sold out' : `${d.stock} left` }),
          ),
        );
        // A case deal: add a whole case in one tap.
        const size = cases.get(d.id);
        const caseBtn = size && !d.soldOut
          ? el('button', {
              type: 'button',
              class: 'case-btn',
              text: `+ case (${size})`,
              disabled: n + size > Math.min(size * 5, d.stock),
              title: n + size > d.stock ? `only ${d.stock} in stock` : '',
              onclick: () => {
                cashDrinks.set(d.id, n + size);
                renderDrinks(state);
                updateCash();
              },
            })
          : null;
        if (!n) return caseBtn ? el('span', { class: 'tile-wrap case' }, tile, caseBtn) : tile;
        const minus = el('button', {
          type: 'button',
          class: 'badge',
          text: String(n),
          'aria-label': `take one ${drinkName(d)} off`,
          onclick: () => {
            cashDrinks.set(d.id, n - 1);
            renderDrinks(state);
            updateCash();
          },
        });
        return el('span', { class: `tile-wrap${caseBtn ? ' case' : ''}` }, tile, minus, caseBtn);
      }),
    );
  }

  /* ---------- SCREEN ---------- */
  // Every offer that's on, by name, at the top of the sale card.
  function renderOffersList(s) {
    const list = s.offers || [];
    $('#regOffers').classList.toggle('hidden', !list.length);
    $('#regOffersList').replaceChildren(
      ...list.map((o) => el('li', {}, el('b', { text: o.name }), o.showNew ? el('span', { class: 'offer-new', text: 'new' }) : '', `: ${PPOffers.describe(o, (c) => money(c, s.currency), false)}`)),
    );
  }

  /* ---------- BREAK-EVEN ---------- */
  // The box under the header: asked for every 20 seconds at most, with the
  // register's own refresh. Cashiers get no dollar amounts from the server.
  let beAt = 0;
  async function loadBreakEven(force) {
    if (!force && Date.now() - beAt < 20000) return;
    beAt = Date.now();
    try {
      renderBreakEven(await api('/api/register/break-even'));
    } catch {
      /* leave the last one showing */
    }
  }
  function renderBreakEven(b) {
    const box = $('#regBe');
    box.classList.remove('hidden');
    box.classList.toggle('tappable', b.withMoney);
    box.title = b.withMoney ? 'open the today tab for the full breakdown' : '';
    $('#regBeLabel').textContent = b.label;
    $('#regBeFill').style.width = `${b.fillPct}%`;
    $('#regBeFill').classList.toggle('short', !b.reached);
    $('#regBeLine').style.left = `${b.linePct}%`;
    $('#regBeNums').classList.toggle('hidden', !b.withMoney);
    if (b.withMoney) {
      $('#regBeTaken').textContent = money(b.takenInCents, state ? state.currency : undefined);
      $('#regBeCover').textContent = money(b.toCoverCents, state ? state.currency : undefined);
    }
    const days = b.daysLeft > 0 ? `, with ${plural(b.daysLeft, 'day', 'days')} left` : '';
    let text;
    if (b.empty) text = 'nothing to cover yet.';
    else if (b.reached) {
      text = 'broke even';
      if (b.withMoney && b.atLabel) text += `${b.kind === 'today' ? ' at' : ' on'} ${b.atLabel}`;
      text += ' ✓';
      if (b.withMoney) text += `  ${money(b.pastCents, state ? state.currency : undefined)} past it`;
    } else if (b.withMoney) {
      text = `${money(b.shortCents, state ? state.currency : undefined)} to go`;
      if (b.pattiesToGo) text += ` · about ${plural(b.pattiesToGo, 'more patty', 'more patties')}`;
      text += days;
    } else {
      text = b.pattiesToGo ? `about ${plural(b.pattiesToGo, 'more patty', 'more patties')} to go${days}` : `not there yet${days}`;
    }
    $('#regBeText').textContent = text;
    $('#regBeText').className = `be-text ${b.reached ? 'ok' : 'short'}`;
  }
  $('#regBe').addEventListener('click', () => {
    if ($('#regBe').classList.contains('tappable')) location.href = '/admin';
  });

  function render(s) {
    state = s;
    loadBreakEven(false);
    renderOffersList(s);
    $('#payPick').classList.toggle('hidden', !s.canScanToPay);
    if (!s.canScanToPay && payBy === 'card') payBy = 'cash';
    $('#receiptEmail').classList.toggle('hidden', !s.canEmail || payBy !== 'cash');
    $('#giveForm').classList.toggle('hidden', !s.canEmail);
    $('#qrMinutes').textContent = s.qrMinutes;
    if (s.openQr && !qr.id) resumeQr(s.openQr);
    if (s.openTap && !tp.id && !qr.id) resumeTap(s.openTap);
    $('#who').textContent = `${s.user.name} · ${s.user.role}`;
    $('#available').textContent = s.pool.available;
    $('#stockLine').textContent =
      s.pattyStock === null ? '' : `in stock: ${plural(s.pattyStock, 'patty', 'patties')} · ${s.pattiesLeft} left to sell${s.drinks.length ? ' · drinks shown on each button' : ''}`;
    $('#heldLine').textContent = `${plural(s.pool.held, 'held', 'held')} by open free codes`;
    $('#closedNote').hidden = s.boothOpen;
    $('#today').textContent = new Date().toLocaleDateString('en-CA', { weekday: 'short', month: 'short', day: 'numeric' });
    $('#sGifted').textContent = s.today.gifted;
    $('#sClaimed').textContent = s.today.claimed;
    $('#sPickups').textContent = s.today.pickups;
    $('#sRaised').textContent = money(s.today.raisedCents, s.currency);

    $('#vouchers').replaceChildren(
      ...(s.vouchers.length
        ? s.vouchers.map((v) => el('li', {}, el('span', { class: 'mono', text: v.code }), el('span', { class: 'small muted', text: `until ${time(v.expires_at)}` })))
        : [el('li', { class: 'muted', text: 'none right now' })]),
    );
    $('#activity').replaceChildren(
      ...s.activity.map((a) => el('li', {}, el('span', { text: activityLine(a, s.currency, { showMoney: false }) }), el('span', { class: 'muted', text: time(a.at) }))),
    );
    renderDrinks(s);
    cap();
    updateCash();
  }

  async function refresh() {
    render(await api('/api/register/state'));
  }

  function showResult(text, good) {
    const r = $('#result');
    r.textContent = text;
    r.className = `result ${good ? 'good' : 'bad'}`;
    clearTimeout(showResult.t);
    showResult.t = setTimeout(() => r.classList.add('hidden'), 8000);
  }

  /* ---------- REDEEM ---------- */
  $('#redeemForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = $('#code').value.trim();
    if (!code) return;
    try {
      const r = await api('/api/register/redeem', { method: 'POST', body: { code } });
      const things = [r.qty ? plural(r.qty, 'patty', 'patties') : '', ...(r.drinks || []).map((d) => `${d.qty} ${d.name}`)].filter(Boolean);
      showResult(r.kind === 'free' ? `${r.code}: give one free patty.` : `${r.code}: hand over ${things.join(' + ')} (already paid online).`, true);
      $('#code').value = '';
      refresh().catch(() => {});
    } catch (err) {
      showResult(err.message, false);
    }
    $('#code').focus();
  });

  $('#cashGo').addEventListener('click', async () => {
    if (payBy === 'card') return startQr();
    if (payBy === 'tap') return startTap();
    if (payBy === 'split') return splitBy === 'tap' ? startTap(splitCash()) : startQr(splitCash());
    const selfQty = cashSelf.value;
    const giftQty = cashGift.value;
    const drinks = chosen();
    const offer = deal();
    const total = (selfQty + giftQty) * state.priceCents + drinks.reduce((sum, d) => sum + d.qty * d.priceCents, 0) - offer.savingCents;
    const email = $('#cashEmail').value.trim();
    const lines = [`${selfQty} for the customer, ${giftQty} for the pool.`, ...drinks.map((d) => `${d.qty} ${drinkName(d)}`)];
    if (offer.offer) lines.push(`offer: ${offer.offer.name} −${money(offer.savingCents, state.currency)}`);
    if (email) lines.push(`receipt to ${email}`);
    const got = cashCents();
    if (got !== null) lines.push(`cash received ${money(got, state.currency)} · change ${money(got - total, state.currency)}`);
    if (!confirm(`Record a cash sale of ${money(total, state.currency)}?\n${lines.join('\n')}`)) return;
    try {
      const r = await api('/api/register/cash', {
        method: 'POST',
        body: { selfQty, giftQty, email, drinks: drinks.map((d) => ({ id: d.id, qty: d.qty })), cashCents: got },
      });
      showLastSale({ ...r, title: 'cash sale recorded' });
      resetSale();
      endPutBack();
      refresh().catch(() => {});
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  // The last sale stays up for a minute, so the cashier can read out the
  // receipt number if asked.
  function showLastSale(r) {
    $('#lsTitle').textContent = r.title;
    $('#lsNo').textContent = r.receipt;
    $('#lsWhat').textContent = `${money(r.amountCents, state.currency)} · ${r.lines.join(' + ')}${r.changeCents ? ` · change ${money(r.changeCents, state.currency)}` : ''}`;
    $('#lsEmail').textContent = r.card
      ? 'paid by card. stripe emails their receipt.'
      : !r.email
        ? 'no receipt email'
        : r.emailed
          ? `receipt emailed to ${r.email}`
          : `the receipt email to ${r.email} didn't send. the receipt is saved.`;
    $('#lastSale').classList.remove('hidden');
    clearTimeout(showLastSale.t);
    showLastSale.t = setTimeout(() => $('#lastSale').classList.add('hidden'), 60000);
  }

  /* ---------- SCAN-TO-PAY ---------- */
  // The register shows a QR; the customer pays on their own phone. This
  // checks with the server every 2 seconds and flips to paid once Stripe
  // confirms. After the time runs out the server cancels the sale.
  const qr = { id: null, endsAt: 0, poll: null, tick: null, busy: false };

  function showPanel(which) {
    for (const p of ['saleForm', 'qrPanel', 'tapPanel', 'qrPaid', 'qrGone']) $(`#${p}`).classList.toggle('hidden', p !== which);
  }

  function stopQr() {
    clearInterval(qr.poll);
    clearInterval(qr.tick);
    qr.poll = null;
    qr.tick = null;
  }

  function tick() {
    const left = Math.max(0, Math.round((qr.endsAt - Date.now()) / 1000));
    $('#qrLeft').textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
    $('.qr-time').classList.toggle('low', left <= 60);
    if (!left) checkQr();
  }

  function showQr(v) {
    qr.id = v.id;
    qr.endsAt = Date.now() + v.secondsLeft * 1000;
    $('#qrImg').src = `/api/register/qr/${encodeURIComponent(v.id)}/code.svg`;
    $('#qrTotal').textContent = money(v.cardCents, state.currency);
    $('#qrWhat').textContent = saleWhat(v.selfQty, v.giftQty, v.drinks);
    showSplitLine('#qrSplit', v);
    showPanel('qrPanel');
    stopQr();
    tick();
    qr.tick = setInterval(tick, 1000);
    qr.poll = setInterval(checkQr, 2000);
  }

  // Where the sale stands now: waiting, paid or cancelled.
  function applyQr(v) {
    if (v.id !== qr.id) return;
    if (v.status === 'waiting') return;
    stopQr();
    lastMode = 'qr';
    if (v.status === 'paid') showQrPaid(v);
    else showGone(v);
    refresh().catch(() => {});
  }

  // Split purchase: the cash part already taken, on the waiting screens.
  function showSplitLine(sel, v) {
    $(sel).classList.toggle('hidden', !v.splitCashCents);
    $(sel).textContent = v.splitCashCents ? `split: cash ✓ ${money(v.splitCashCents, state.currency)} · card ${money(v.cardCents, state.currency)} of ${money(v.amountCents, state.currency)}` : '';
  }

  let lastSplit = false;
  function showGone(v) {
    $('#qgWhat').textContent = lastMode === 'tap' ? 'tap sale' : 'sale';
    const back = v && v.splitCashCents;
    lastSplit = Boolean(back);
    $('#qgCashBack').classList.toggle('hidden', !back);
    $('#qgCashBack').textContent = back ? `split: give back the ${money(v.splitCashCents, state.currency)} cash they paid.` : '';
    showPanel('qrGone');
  }

  async function checkQr() {
    if (!qr.id || qr.busy) return;
    qr.busy = true;
    try {
      applyQr(await api(`/api/register/qr/${encodeURIComponent(qr.id)}`));
    } catch {
      // a dropped connection: try again on the next check
    } finally {
      qr.busy = false;
    }
  }

  async function startQr(splitCashCents) {
    $('#cashGo').disabled = true;
    try {
      const v = await api('/api/register/qr', {
        method: 'POST',
        body: { selfQty: cashSelf.value, giftQty: cashGift.value, drinks: chosen().map((d) => ({ id: d.id, qty: d.qty })), splitCashCents: splitCashCents || null },
      });
      showQr(v);
    } catch (err) {
      toast(err.message, 'bad');
    }
    updateCash();
  }

  async function resumeQr(id) {
    qr.id = id;
    try {
      const v = await api(`/api/register/qr/${encodeURIComponent(id)}`);
      if (v.status === 'waiting') showQr(v);
      else qr.id = null;
    } catch {
      qr.id = null;
    }
  }

  function showQrPaid(v) {
    const hand = handOver(v.selfQty, v.drinks);
    const tap = lastMode === 'tap';
    $('#qpTitle').textContent = `paid ✓ ${money(v.amountCents, state.currency)}${v.splitCashCents ? ` (card ${money(v.cardCents, state.currency)} + cash ${money(v.splitCashCents, state.currency)})` : ''}`;
    $('#qpNo').textContent = v.receipt;
    $('#qpVia').textContent = tap ? 'tap' : 'card';
    $('#qpHint').textContent = tap
      ? { note: `matched by the note ${v.receipt}.`, amount: 'matched by the amount (no note).', manual: 'linked by hand on the receipts tab.' }[v.match] || ''
      : 'their phone shows "show this to the cashier" with the same receipt number.';
    $('#qpHand').textContent = hand ? `hand over: ${hand}` : 'nothing to hand over: it was all for the pool.';
    $('#qpPool').textContent = v.giftQty ? `+${v.giftQty} into the pool. there are now ${v.poolAvailable} waiting.` : '';
    showPanel('qrPaid');
    showLastSale({ title: tap ? 'tap sale paid' : 'card sale paid', receipt: v.receipt, amountCents: v.amountCents, lines: [saleWhat(v.selfQty, v.giftQty, v.drinks)], card: true });
    endPutBack();
  }

  // Cancel the QR. If they paid at that very moment, it shows as paid.
  async function cancelQr() {
    stopQr();
    try {
      const v = await api(`/api/register/qr/${encodeURIComponent(qr.id)}/cancel`, { method: 'POST' });
      if (v.status === 'waiting') return showQr(v);
      return v;
    } catch (err) {
      toast(err.message, 'bad');
      qr.poll = setInterval(checkQr, 2000);
      qr.tick = setInterval(tick, 1000);
      return null;
    }
  }

  $('#qrCancel').addEventListener('click', async () => {
    const v = await cancelQr();
    if (v) applyQr(v);
  });

  // Same order, paid in cash instead.
  $('#qrCash').addEventListener('click', async () => {
    const v = await cancelQr();
    if (!v) return;
    if (v.status === 'paid') return applyQr(v);
    qr.id = null;
    showPanel('saleForm');
    setPayBy('cash');
    refresh().catch(() => {});
  });

  $('#qrAgain').addEventListener('click', () => {
    qr.id = null;
    tp.id = null;
    showPanel('saleForm');
    // A split goes back to the sale with its cash part, to check first.
    if (lastSplit) setPayBy('split');
    else if (lastMode === 'tap') {
      setPayBy('tap');
      startTap();
    } else {
      setPayBy('card');
      startQr();
    }
  });

  for (const b of ['#qrNext', '#qrNew']) {
    $(b).addEventListener('click', () => {
      qr.id = null;
      tp.id = null;
      resetSale();
      showPanel('saleForm');
    });
  }

  /* ---------- TAP-TO-PAY ---------- */
  // The cashier takes the card in the Stripe Terminal app on their phone,
  // with the receipt number in the note. This checks with the server every
  // 3 seconds and flips to paid once Stripe reports the payment. After a
  // few minutes it asks whether to keep waiting.
  const tp = { id: null, startedAt: 0, poll: null, busy: false, quietUntil: 0 };

  function stopTap() {
    clearInterval(tp.poll);
    tp.poll = null;
  }

  function showTap(v) {
    const amount = money(v.cardCents, state.currency);
    tp.id = v.id;
    tp.startedAt = Date.now() - v.ageSeconds * 1000;
    tp.quietUntil = 0;
    $('#tapNo').textContent = v.receipt;
    $('#tapTotal').textContent = amount;
    $('#tapWhat').textContent = saleWhat(v.selfQty, v.giftQty, v.drinks);
    showSplitLine('#tapSplit', v);
    tp.splitCash = v.splitCashCents;
    $('#tapNoteNo').textContent = v.receipt;
    $('#tapStepAmount').textContent = v.splitCashCents ? `${amount}, not the full ${money(v.amountCents, state.currency)}` : amount;
    $('#tapStepNo').textContent = v.receipt;
    $('#tapHow').textContent = `this flips to paid by itself once stripe reports a ${amount} payment with the note ${v.receipt}. no note, or a typo? it still matches if it's the only ${amount} tap sale waiting.`;
    showPanel('tapPanel');
    slowCheck();
    stopTap();
    tp.poll = setInterval(checkTap, 3000);
  }

  // "No payment seen yet" after the set minutes, and again after each
  // "keep waiting".
  function slowCheck() {
    const due = tp.startedAt + state.tapPromptMinutes * 60000;
    $('#tapSlow').classList.toggle('hidden', Date.now() < Math.max(due, tp.quietUntil));
  }

  function applyTap(v) {
    if (v.id !== tp.id) return;
    slowCheck();
    if (v.status === 'waiting') return;
    stopTap();
    lastMode = 'tap';
    tp.id = null;
    if (v.status === 'paid') showQrPaid(v);
    else showGone(v);
    refresh().catch(() => {});
  }

  async function checkTap() {
    if (!tp.id || tp.busy) return;
    tp.busy = true;
    try {
      applyTap(await api(`/api/register/tap/${encodeURIComponent(tp.id)}`));
    } catch {
      // a dropped connection: try again on the next check
    } finally {
      tp.busy = false;
    }
  }

  async function startTap(splitCashCents) {
    $('#cashGo').disabled = true;
    try {
      const v = await api('/api/register/tap', {
        method: 'POST',
        body: { selfQty: cashSelf.value, giftQty: cashGift.value, drinks: chosen().map((d) => ({ id: d.id, qty: d.qty })), splitCashCents: splitCashCents || null },
      });
      showTap(v);
    } catch (err) {
      toast(err.message, 'bad');
    }
    updateCash();
  }

  async function resumeTap(id) {
    tp.id = id;
    try {
      const v = await api(`/api/register/tap/${encodeURIComponent(id)}`);
      if (v.status === 'waiting') showTap(v);
      else tp.id = null;
    } catch {
      tp.id = null;
    }
  }

  async function cancelTap() {
    stopTap();
    try {
      return await api(`/api/register/tap/${encodeURIComponent(tp.id)}/cancel`, { method: 'POST' });
    } catch (err) {
      toast(err.message, 'bad');
      tp.poll = setInterval(checkTap, 3000);
      return null;
    }
  }

  $('#tapCancel').addEventListener('click', async () => {
    const back = tp.splitCash ? `\nGive back the ${money(tp.splitCash, state.currency)} cash they paid.` : '';
    if (!confirm(`Cancel this tap sale?\nOnly if the customer did not pay. Its receipt number is kept and shown as cancelled.${back}`)) return;
    const v = await cancelTap();
    if (v) applyTap(v);
  });

  // Same order, paid in cash instead (the tap sale is cancelled).
  $('#tapCash').addEventListener('click', async () => {
    const v = await cancelTap();
    if (!v) return;
    if (v.status === 'paid') return applyTap(v);
    tp.id = null;
    showPanel('saleForm');
    setPayBy('cash');
    refresh().catch(() => {});
  });

  $('#tapKeep').addEventListener('click', () => {
    tp.quietUntil = Date.now() + state.tapPromptMinutes * 60000;
    slowCheck();
  });

  /* ---------- FREE-PATTY-FOR-SOMEONE ---------- */
  function giveProblemTitle(err) {
    const d = err.data || {};
    if (d.emailUsed) return 'already used today.';
    if (d.staff) return "can't send to a team member.";
    return "couldn't send it.";
  }

  // "Put it back in the pool" stays until the next sale, or for the
  // minutes the server allows.
  let given = null;
  function endPutBack() {
    clearTimeout(endPutBack.t);
    given = null;
    $('#putBack').classList.add('hidden');
  }

  $('#giveEmail').addEventListener('input', () => {
    $('#giveProblem').classList.add('hidden');
    $('#giveSent').classList.add('hidden');
    $('#giveBack').classList.add('hidden');
    $('#giveGo').disabled = !EMAIL_OK.test($('#giveEmail').value.trim());
  });

  $('#giveForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('#giveEmail').value.trim();
    if (!EMAIL_OK.test(email)) return;
    $('#giveGo').disabled = true;
    $('#giveProblem').classList.add('hidden');
    try {
      const r = await api('/api/register/free-code', { method: 'POST', body: { email } });
      $('#giveSentTitle').textContent = `free patty · ${r.code} ✓ redeemed`;
      $('#giveSentHand').textContent = `hand over 1 patty now.${r.giftReceipt ? ` it came from ${r.giftReceipt}'s gift.` : ''}`;
      $('#giveSentTo').textContent = `code emailed to ${r.sentTo} as their record.`;
      $('#giveBack').classList.add('hidden');
      $('#giveSent').classList.remove('hidden');
      $('#putBack').classList.remove('hidden');
      $('#putBack').disabled = false;
      given = { id: r.voucherId, code: r.code };
      clearTimeout(endPutBack.t);
      endPutBack.t = setTimeout(endPutBack, state.putBackMinutes * 60000);
      $('#giveEmail').value = '';
      refresh().catch(() => {});
    } catch (err) {
      $('#giveProblemTitle').textContent = giveProblemTitle(err);
      $('#giveProblemText').textContent = err.message;
      $('#giveProblem').classList.remove('hidden');
      $('#giveGo').disabled = false;
    }
  });

  $('#putBack').addEventListener('click', async () => {
    if (!given) return;
    if (!confirm(`Put ${given.code} back in the pool?\nOnly if the patty didn't go out.`)) return;
    $('#putBack').disabled = true;
    try {
      const r = await api(`/api/register/free/${given.id}/put-back`, { method: 'POST' });
      endPutBack();
      $('#giveSent').classList.add('hidden');
      $('#giveBackTitle').textContent = `${r.code} put back · +1 to the pool`;
      $('#giveBack').classList.remove('hidden');
      refresh().catch(() => {});
    } catch (err) {
      toast(err.message, 'bad');
      endPutBack();
    }
  });

  /* ---------- START ---------- */
  function start() {
    $('#app').classList.remove('hidden');
    if (started) return refresh().catch(() => {});
    started = true;
    poll(async () => {
      try {
        await refresh();
      } catch (err) {
        if (err.status === 401) location.replace('/login?next=/register');
        throw err;
      }
    }, 4000);
  }

  PP.signedIn().then((user) => {
    PP.menu(user, 'register');
    start();
  });
})();
