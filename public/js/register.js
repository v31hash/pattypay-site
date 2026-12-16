/* -----------------------------------------------------------------------
  REGISTER
  ------------------------------------------------------------------------ */
(function () {
  'use strict';

  const { $, el, api, money, toast, poll, stepper, plural, time, activityLine } = PP;
  const EMAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  let state = null;
  const cashDrinks = new Map(); // drink id -> how many in this cash sale
  let started = false;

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
    updateCash();
  };
  const cashSelf = stepper($('#cashSelf'), { min: 0, max: 50, value: 1, onChange: changed });
  const cashGift = stepper($('#cashGift'), { min: 0, max: 50, value: 0, onChange: changed });

  const chosen = () => (state ? state.drinks.filter((d) => cashDrinks.get(d.id) > 0).map((d) => ({ ...d, qty: cashDrinks.get(d.id) })) : []);
  const drinkName = (d) => `${d.brand} ${d.flavour}`;

  /* ---------- CASH-SALE ---------- */
  function updateCash() {
    if (!state) return;
    const n = cashSelf.value + cashGift.value;
    const drinks = chosen();
    const parts = [];
    if (cashSelf.value) parts.push(`${cashSelf.value} for them`);
    if (cashGift.value) parts.push(`${cashGift.value} for the pool`);
    for (const d of drinks) parts.push(`${d.qty} ${drinkName(d)}`);
    const total = n * state.priceCents + drinks.reduce((sum, d) => sum + d.qty * d.priceCents, 0);
    $('#cashSummary').textContent = parts.join(' + ') || 'add a patty or a drink';
    $('#cashTotal').textContent = money(total, state.currency);
    const email = $('#cashEmail').value.trim();
    $('#cashGo').disabled = (n < 1 && !drinks.length) || (email !== '' && !EMAIL_OK.test(email));
  }
  $('#cashEmail').addEventListener('input', updateCash);

  /* ---------- DRINKS ---------- */
  // One button per drink: tap to add one, tap the red number to take one off.
  function renderDrinks(s) {
    $('#drinkArea').classList.toggle('hidden', !s.drinks.length);
    for (const id of [...cashDrinks.keys()]) {
      const d = s.drinks.find((x) => x.id === id);
      if (!d || d.soldOut) cashDrinks.delete(id);
      else if (cashDrinks.get(id) > d.stock) cashDrinks.set(id, d.stock);
    }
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
              if (n >= Math.min(10, d.stock)) return toast(`only ${d.stock} ${drinkName(d)} in stock.`, 'bad');
              cashDrinks.set(d.id, n + 1);
              renderDrinks(state);
              updateCash();
            },
          },
          el('b', { text: drinkName(d) }),
          el('span', {}, money(d.priceCents, s.currency), ' · ', el('span', { class: 'left', text: d.soldOut ? 'sold out' : `${d.stock} left` })),
        );
        if (!n) return tile;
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
        return el('span', { class: 'tile-wrap' }, tile, minus);
      }),
    );
  }

  /* ---------- SCREEN ---------- */
  function render(s) {
    state = s;
    $('#receiptEmail').classList.toggle('hidden', !s.canEmail);
    $('#giveForm').classList.toggle('hidden', !s.canEmail);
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
    const selfQty = cashSelf.value;
    const giftQty = cashGift.value;
    const drinks = chosen();
    const total = (selfQty + giftQty) * state.priceCents + drinks.reduce((sum, d) => sum + d.qty * d.priceCents, 0);
    const email = $('#cashEmail').value.trim();
    const lines = [`${selfQty} for the customer, ${giftQty} for the pool.`, ...drinks.map((d) => `${d.qty} ${drinkName(d)}`)];
    if (email) lines.push(`receipt to ${email}`);
    if (!confirm(`Record a cash sale of ${money(total, state.currency)}?\n${lines.join('\n')}`)) return;
    try {
      const r = await api('/api/register/cash', {
        method: 'POST',
        body: { selfQty, giftQty, email, drinks: drinks.map((d) => ({ id: d.id, qty: d.qty })) },
      });
      showLastSale(r);
      cashSelf.set(1);
      cashGift.set(0);
      cashDrinks.clear();
      $('#cashEmail').value = '';
      refresh().catch(() => {});
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  // The last sale stays up for a minute, so the cashier can read out the
  // receipt number if asked.
  function showLastSale(r) {
    $('#lsNo').textContent = r.receipt;
    $('#lsWhat').textContent = `${money(r.amountCents, state.currency)} · ${r.lines.join(' + ')}`;
    $('#lsEmail').textContent = !r.email ? 'no receipt email' : r.emailed ? `receipt emailed to ${r.email}` : `the receipt email to ${r.email} didn't send. the receipt is saved.`;
    $('#lastSale').classList.remove('hidden');
    clearTimeout(showLastSale.t);
    showLastSale.t = setTimeout(() => $('#lastSale').classList.add('hidden'), 60000);
  }

  /* ---------- FREE-PATTY-FOR-SOMEONE ---------- */
  function giveProblemTitle(err) {
    const d = err.data || {};
    if (d.emailUsed) return 'already used today.';
    if (d.staff) return "can't send to a team member.";
    return "couldn't send it.";
  }

  $('#giveEmail').addEventListener('input', () => {
    $('#giveProblem').classList.add('hidden');
    $('#giveSent').classList.add('hidden');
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
      $('#giveSentTitle').textContent = `code sent to ${r.sentTo}`;
      $('#giveSent').classList.remove('hidden');
      $('#giveEmail').value = '';
      refresh().catch(() => {});
    } catch (err) {
      $('#giveProblemTitle').textContent = giveProblemTitle(err);
      $('#giveProblemText').textContent = err.message;
      $('#giveProblem').classList.remove('hidden');
      $('#giveGo').disabled = false;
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
