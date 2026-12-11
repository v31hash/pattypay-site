(function () {
  const { $, el, api, money, toast, poll, stepper, plural, time } = PP;
  let state = null;
  let started = false;

  const LABELS = {
    gift: 'gifted to the pool',
    sale: 'sold',
    redeem: 'free patty given',
    pickup: 'online order picked up',
    adjust: 'pool corrected',
    refund: 'refunded',
    note: 'note',
    settings: 'settings changed',
    account: 'accounts',
    signin: 'signed in',
  };

  const cashSelf = stepper($('#cashSelf'), { min: 0, max: 50, value: 1, onChange: updateCash });
  const cashGift = stepper($('#cashGift'), { min: 0, max: 50, value: 0, onChange: updateCash });

  function updateCash() {
    if (!state) return;
    const n = cashSelf.value + cashGift.value;
    const parts = [];
    if (cashSelf.value) parts.push(`${cashSelf.value} for them`);
    if (cashGift.value) parts.push(`${cashGift.value} for the pool`);
    $('#cashSummary').textContent = parts.join(' + ') || 'add a patty';
    $('#cashTotal').textContent = money(n * state.priceCents, state.currency);
    $('#cashGo').disabled = n < 1;
  }

  function render(s) {
    state = s;
    $('#who').textContent = `${s.user.name} · ${s.user.role}`;
    $('#adminLink').classList.toggle('hidden', !['owner', 'admin'].includes(s.user.role));
    $('#available').textContent = s.pool.available;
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
      ...s.activity.map((a) =>
        el(
          'li',
          {},
          el('span', {}, `${LABELS[a.type] || a.type}${a.code ? ` · ${a.code}` : ''}${a.patties_delta ? ` (${a.patties_delta > 0 ? '+' : ''}${a.patties_delta})` : ''}${a.actor ? ` · ${a.actor}` : ''}`),
          el('span', { class: 'muted', text: time(a.at) }),
        ),
      ),
    );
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

  $('#redeemForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = $('#code').value.trim();
    if (!code) return;
    try {
      const r = await api('/api/register/redeem', { method: 'POST', body: { code } });
      showResult(r.kind === 'free' ? `${r.code}: give one free patty.` : `${r.code}: hand over ${plural(r.qty, 'patty', 'patties')} (already paid online).`, true);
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
    if (!confirm(`Record a cash sale of ${money((selfQty + giftQty) * state.priceCents, state.currency)}?\n${selfQty} for the customer, ${giftQty} for the pool.`)) return;
    try {
      await api('/api/register/cash', { method: 'POST', body: { selfQty, giftQty } });
      toast('cash sale recorded.', 'good');
      cashSelf.set(1);
      cashGift.set(0);
      refresh().catch(() => {});
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  $('#logout').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    location.reload();
  });

  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/auth/login', { method: 'POST', body: { username: $('#username').value, password: $('#password').value } });
      $('#password').value = '';
      start();
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  function start() {
    $('#login').classList.add('hidden');
    $('#app').classList.remove('hidden');
    if (started) return refresh().catch(() => {});
    started = true;
    poll(async () => {
      try {
        await refresh();
      } catch (err) {
        if (err.status === 401) location.reload();
        throw err;
      }
    }, 4000);
  }

  api('/api/auth/me').then(({ user }) => {
    if (user) start();
    else $('#login').classList.remove('hidden');
  });
})();
