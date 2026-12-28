(function () {
  const { $, el, api, money, toast, poll, stepper } = PP;
  let state = null;
  const drinkQty = new Map(); // drink id -> how many
  let drinksKey = '';

  // "for me" + "for the pool" together can't go past the patties left.
  let capping = false;
  function cap() {
    if (!state || capping) return;
    capping = true;
    const left = state.pattiesLeft === null ? Infinity : state.pattiesLeft;
    self.setMax(Math.max(0, Math.min(state.maxSelfQty, left - gift.value)));
    gift.setMax(Math.max(0, Math.min(state.maxGiftQty, left - self.value)));
    capping = false;
  }
  const changed = () => {
    cap();
    if (state) renderDrinks(state);
    update();
  };
  const self = stepper($('#selfStep'), { min: 0, max: 10, value: 0, onChange: changed });
  const gift = stepper($('#giftStep'), { min: 0, max: 20, value: 0, onChange: changed });

  const chosenDrinks = () => (state ? state.drinks.filter((d) => drinkQty.get(d.id) > 0).map((d) => ({ ...d, qty: drinkQty.get(d.id) })) : []);

  /* ---------- OFFERS ---------- */
  // The offer this order gets (one at most, the bigger saving), worked out
  // the same way the server does. Patties for the pool never count, and a
  // free drink is optional.
  function deal() {
    if (!state || !state.offers || !state.offers.length) return { offer: null, savingCents: 0, free: {}, hint: null };
    return PPOffers.evaluate(state.offers, { selfQty: self.value, drinks: chosenDrinks().map((d) => ({ id: d.id, qty: d.qty })) }, { pattyCents: state.priceCents, drinks: state.drinks });
  }
  function freeDrinkIds() {
    // Still free to pick, or already free in this sale.
    // Every offer with a free drink still to pick, not only the one named.
    const d = deal();
    return new Set([...(d.pickable || []), ...Object.keys(d.free).map(Number)]);
  }
  const pl = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  // Every offer that's on, by name.
  function renderBanner(s) {
    const list = s.offers || [];
    $('#offersBanner').classList.toggle('hidden', !list.length);
    $('#offersList').replaceChildren(
      ...list.map((o) => el('li', {}, el('b', { text: o.name }), o.showNew ? el('span', { class: 'offer-new', text: 'new' }) : '', `: ${PPOffers.describe(o, (c) => money(c, s.currency), true)}`)),
    );
  }
  function renderOffer(d) {
    const box = $('#offerBox');
    box.classList.toggle('hidden', !d.offer && !d.hint);
    box.classList.toggle('hint', Boolean(d.hint));
    if (!d.offer && !d.hint) return;
    const cur = state.currency;
    if (d.offer && !d.hint) {
      $('#offerTitle').textContent = `${d.offer.name} ✓`;
      $('#offerText').textContent = d.offer.kind === 'case'
        ? `${pl(d.offer.times, 'whole case', 'whole cases')} at the case price: ${money(d.savingCents, cur)} off.`
        : d.offer.kind === 'price'
          ? `${pl(d.offer.times * d.offer.patties, 'patty', 'patties')} at the offer price: ${money(d.savingCents, cur)} off.`
          : `your ${Object.keys(d.free).length > 1 || Object.values(d.free)[0] > 1 ? 'drinks are' : 'drink is'} free: ${money(d.savingCents, cur)} off.`;
    } else if (d.offer) {
      $('#offerTitle').textContent = `you're getting ${d.offer.name} (${money(d.savingCents, cur)} off)`;
      $('#offerText').textContent = `pick a drink tagged "free" and it's free instead (${d.hint.name}), which saves more. no drink? no problem, carry on to checkout.`;
    } else {
      $('#offerTitle').textContent = `pick your free drink 🎉`;
      $('#offerText').textContent = `${d.hint.name}: ${d.hint.left === 1 ? 'a drink' : `${d.hint.left} drinks`} tagged "free" below ${d.hint.left === 1 ? 'is' : 'are'} on us. no drink? no problem, carry on to checkout.`;
    }
  }

  function update() {
    if (!state) return;
    const cur = state.currency;
    const lines = [];
    if (self.value) lines.push([`${self.value} ${self.value === 1 ? 'patty' : 'patties'} for me`, self.value * state.priceCents]);
    if (gift.value) lines.push([`${gift.value} ${gift.value === 1 ? 'patty' : 'patties'} for the pool`, gift.value * state.priceCents]);
    for (const d of chosenDrinks()) lines.push([`${d.qty} ${d.brand} ${d.flavour}`, d.qty * d.priceCents]);
    const offer = deal();
    renderOffer(offer);
    if (offer.offer) lines.push([`offer: ${offer.offer.name}`, -offer.savingCents]);
    const total = lines.reduce((sum, [, c]) => sum + c, 0);
    $('#orderLines').replaceChildren(...lines.map(([text, c]) => el('li', { class: c < 0 ? 'offer' : '' }, el('span', { text }), el('span', { text: money(c, cur) }))));
    $('#orderLines').classList.toggle('hidden', lines.length < 2);
    $('#summary').textContent = lines.length ? 'total' : 'choose at least one';
    $('#total').textContent = money(total, cur);
    $('#pay').disabled = !lines.length || !state.onlinePayments;
  }

  // Drinks, grouped by brand, each with its own - n + control.
  function renderDrinks(s) {
    $('#drinksBox').classList.toggle('hidden', !s.drinks.length);
    const free = freeDrinkIds();
    const cases = new Map();
    for (const o of s.offers || []) if (o.kind === 'case') for (const c of o.cases || []) if (!cases.has(c.id)) cases.set(c.id, c.size);
    const key = JSON.stringify([s.drinks.map((d) => [d.id, d.priceCents, d.soldOut, d.left]), [...free], [...cases]]);
    if (key === drinksKey) return;
    drinksKey = key;
    const list = [];
    let brand = null;
    for (const d of s.drinks) {
      if (d.brand !== brand) {
        brand = d.brand;
        list.push(el('div', { class: 'brand-head', text: brand }));
      }
      if (d.soldOut) drinkQty.delete(d.id);
      const label = el(
        'div',
        { class: 'label' },
        el(
          'b',
          {},
          d.flavour,
          el('span', { class: 'muted price', text: ` · ${money(d.priceCents, s.currency)}` }),
          free.has(d.id) && !d.soldOut ? el('span', { class: 'free-tag', text: 'free' }) : '',
        ),
        d.left ? el('span', { class: 'left', text: `only ${d.left} left` }) : '',
      );
      if (d.soldOut) {
        list.push(el('div', { class: 'stepper drink sold-out' }, label, el('span', { class: 'tag out', text: 'sold out' })));
        continue;
      }
      const ctrl = el(
        'div',
        { class: 'ctrl' },
        el('button', { type: 'button', 'aria-label': `one less ${d.brand} ${d.flavour}`, text: '−' }),
        el('output', { text: String(drinkQty.get(d.id) || 0) }),
        el('button', { type: 'button', 'aria-label': `one more ${d.brand} ${d.flavour}`, text: '+' }),
      );
      const size = cases.get(d.id);
      const top = size ? size * 5 : s.maxDrinkQty;
      const max = Math.min(top, d.left || top);
      // A case deal: "+ case" adds a whole case of this flavour.
      const caseBtn = size && max >= size ? el('button', { type: 'button', class: 'case-btn', text: `+ case (${size})` }) : null;
      const row = el('div', { class: `stepper drink${caseBtn ? ' has-case' : ''}` }, label, caseBtn ? el('div', { class: 'ctrl-case' }, ctrl, caseBtn) : ctrl);
      const st = stepper(row, {
        min: 0,
        max,
        value: Math.min(drinkQty.get(d.id) || 0, max),
        onChange: (n) => {
          drinkQty.set(d.id, n);
          if (caseBtn) caseBtn.disabled = n + size > max;
          update();
        },
      });
      if (caseBtn) caseBtn.addEventListener('click', () => st.set(st.value + size));
      list.push(row);
    }
    $('#drinkList').replaceChildren(...list);
  }

  function render(s) {
    state = s;
    renderBanner(s);
    for (const node of document.querySelectorAll('[data-bind]')) {
      const k = node.dataset.bind;
      if (k in s) node.textContent = s[k];
    }
    // Patties left = stock, less patties already owed to the pool and pickups.
    const soldOut = s.pattiesLeft === 0;
    cap();
    $('#selfSoldOut').classList.toggle('hidden', !soldOut);
    $('#selfNote').textContent = soldOut ? 'sold out right now. check back soon.' : 'pick it up at the booth with a code';
    const few = s.pattiesLeft !== null && s.pattiesLeft > 0 && s.pattiesLeft <= 10;
    $('#pattyLeftNote').textContent = few ? `only ${s.pattiesLeft} ${s.pattiesLeft === 1 ? 'patty' : 'patties'} left right now, for you and the pool together.` : '';
    $('#pattyLeftNote').classList.toggle('hidden', !few);
    renderDrinks(s);
    const online = Boolean(s.onlinePayments);
    $('#orderBox').classList.toggle('hidden', !online);
    $('#cashOnly').classList.toggle('hidden', online);
    const demo = s.onlinePayments === 'demo';
    $('#payNote').textContent = demo
      ? 'demo mode: no real payment is taken.'
      : "apple pay, google pay and cards on stripe's secure page. we never see your card.";
    update();
  }

  $('#pay').addEventListener('click', async () => {
    const btn = $('#pay');
    btn.disabled = true;
    try {
      const drinks = chosenDrinks().map((d) => ({ id: d.id, qty: d.qty }));
      const r = await api('/api/order', { method: 'POST', body: { selfQty: self.value, giftQty: gift.value, drinks } });
      if (r.url) return location.assign(r.url); // Stripe Checkout
      if (r.demo) {
        await api(`/api/order/${r.orderId}/demo-pay`, { method: 'POST' });
        location.assign(`/thanks?o=${r.orderId}`);
      }
    } catch (err) {
      toast(err.message, 'bad');
      btn.disabled = false;
    }
  });

  if (new URLSearchParams(location.search).get('order') === 'cancelled') {
    toast('no worries, nothing was charged.');
    history.replaceState(null, '', '/');
  }

  poll(async () => render(await api('/api/state')), 8000);
})();
