(function () {
  const { $, el, api, money, toast, poll, dateTime } = PP;
  let me = null;
  let data = null;
  let formDirty = false;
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

  // ---------------------------------------------------------------- tabs
  for (const b of document.querySelectorAll('#tabs button')) {
    b.addEventListener('click', () => showTab(b.dataset.tab));
  }
  function showTab(name) {
    for (const b of document.querySelectorAll('#tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
    for (const p of document.querySelectorAll('[data-panel]')) p.classList.toggle('hidden', p.dataset.panel !== name);
    if (name === 'team') loadUsers();
  }

  // ---------------------------------------------------------------- render
  function render(d) {
    data = d;
    const cur = d.currency;
    $('#tAvail').textContent = d.pool.available;
    $('#tHeld').textContent = d.pool.held;
    $('#tGifted').textContent = d.today.gifted;
    $('#tClaimed').textContent = d.today.claimed;
    $('#tPickups').textContent = d.today.pickups;
    $('#tRaised').textContent = money(d.today.raisedCents, cur);

    const hints = [];
    if (!d.payments.mode) hints.push('online orders need STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET in cPanel (see docs/DEPLOY-CPANEL.md).');
    else if (!d.settings.onlinePayments) hints.push('stripe is connected. turn on online orders in settings when you are ready.');
    if (d.payments.mode === 'test') hints.push('stripe is in test mode: no real money is taken.');
    // Private/loopback addresses mean the server can't see real visitors.
    const localIp = /^(127\.|::1$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|f[cd])/i.test(d.yourIp);
    hints.push(
      localIp
        ? `the server sees your address as ${d.yourIp}, so rate limits would treat everyone as one visitor. check TRUST_PROXY (docs/DEPLOY-CPANEL.md).`
        : `the server sees your address as ${d.yourIp}. if that's your public ip, visitor limits work.`,
    );
    $('#setupHints').replaceChildren(el('h3', { text: 'setup' }), ...hints.map((h) => el('p', { class: 'small', text: h })));

    $('#activity').replaceChildren(
      ...d.activity.map((a) =>
        el(
          'li',
          {},
          el(
            'span',
            {},
            `${LABELS[a.type] || a.type}${a.code ? ` · ${a.code}` : ''}${a.patties_delta ? ` (${a.patties_delta > 0 ? '+' : ''}${a.patties_delta})` : ''}${a.cents ? ` · ${money(a.cents, cur)}` : ''}${a.actor ? ` · ${a.actor}` : ''}${a.note && !['signin'].includes(a.type) ? ` · ${a.note}` : ''}`,
          ),
          el('span', { class: 'muted', text: dateTime(a.at) }),
        ),
      ),
    );

    $('#orders').replaceChildren(
      ...d.orders.map((o) =>
        el(
          'tr',
          {},
          el('td', { text: dateTime(o.paid_at || o.created_at) }),
          el('td', { text: o.channel === 'online' ? 'online' : 'cash' }),
          el('td', { text: String(o.self_qty) }),
          el('td', { text: String(o.gift_qty) }),
          el('td', { text: money(o.amount_cents, cur) }),
          el('td', { text: o.status }),
          el('td', { text: o.recorded_by || '' }),
        ),
      ),
    );

    $('#payInfo').textContent = d.payments.mode
      ? `stripe: ${d.payments.mode} mode. webhook address: ${d.payments.webhookUrl}${d.payments.webhookConfigured ? '' : ' (STRIPE_WEBHOOK_SECRET is missing)'}`
      : 'stripe is not connected yet.';

    if (!formDirty) fillSettings(d.settings);
  }

  function fillSettings(s) {
    $('#sName').value = s.businessName;
    $('#sPrice').value = (s.priceCents / 100).toFixed(2);
    $('#sMaxSelf').value = s.maxSelfQty;
    $('#sMaxGift').value = s.maxGiftQty;
    $('#sMinutes').value = s.voucherMinutes;
    $('#sDaily').value = s.perDeviceDaily;
    $('#sPickup').value = s.pickupDays;
    $('#sOpen').checked = s.boothOpen;
    $('#sOnline').checked = s.onlinePayments;
  }

  async function refresh() {
    render(await api('/api/admin/overview'));
  }

  // ---------------------------------------------------------------- settings
  $('#settingsForm').addEventListener('input', () => (formDirty = true));
  $('#settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const price = Math.round(parseFloat(String($('#sPrice').value).replace(/[^0-9.]/g, '')) * 100);
    const num = (id) => Number($(id).value);
    try {
      await api('/api/admin/settings', {
        method: 'PATCH',
        body: {
          businessName: $('#sName').value,
          priceCents: price,
          maxSelfQty: num('#sMaxSelf'),
          maxGiftQty: num('#sMaxGift'),
          voucherMinutes: num('#sMinutes'),
          perDeviceDaily: num('#sDaily'),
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

  // ---------------------------------------------------------------- pool
  $('#adjustForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const patties = Number($('#aQty').value);
    if (!confirm(`${patties > 0 ? 'Add' : 'Remove'} ${Math.abs(patties)} patties ${patties > 0 ? 'to' : 'from'} the pool?`)) return;
    try {
      const r = await api('/api/admin/adjust', { method: 'POST', body: { patties, note: $('#aNote').value } });
      toast(`done. the pool now has ${r.patties}.`, 'good');
      $('#aQty').value = '';
      $('#aNote').value = '';
      refresh().catch(() => {});
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  // ---------------------------------------------------------------- team
  async function loadUsers() {
    if (me?.role !== 'owner') return;
    const { users } = await api('/api/admin/users');
    $('#users').replaceChildren(
      ...users.map((u) => {
        const actions = el('span', { class: 'row' });
        if (u.role !== 'owner') {
          actions.append(
            el('button', {
              class: 'btn small',
              type: 'button',
              text: 'new password',
              onclick: async () => {
                const pw = prompt(`New password for ${u.username} (10+ characters):`);
                if (!pw) return;
                try {
                  await api(`/api/admin/users/${u.id}`, { method: 'PATCH', body: { password: pw } });
                  toast('password changed. they were signed out.', 'good');
                } catch (err) {
                  toast(err.message, 'bad');
                }
              },
            }),
            el('button', {
              class: 'btn small',
              type: 'button',
              text: u.active ? 'pause' : 'turn back on',
              onclick: async () => {
                try {
                  await api(`/api/admin/users/${u.id}`, { method: 'PATCH', body: { active: !u.active } });
                  loadUsers();
                } catch (err) {
                  toast(err.message, 'bad');
                }
              },
            }),
          );
        }
        return el(
          'li',
          { class: 'wrap-actions' },
          el('span', {}, el('b', { text: u.name }), ` · ${u.username} · ${u.role}${u.you ? ' (you)' : ''}${u.active ? '' : ' · paused'}`),
          actions,
        );
      }),
    );
  }

  $('#userForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/admin/users', {
        method: 'POST',
        body: { role: $('#uRole').value, name: $('#uName').value, username: $('#uUser').value, password: $('#uPass').value },
      });
      toast('account added.', 'good');
      for (const id of ['#uName', '#uUser', '#uPass']) $(id).value = '';
      loadUsers();
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  $('#signoutAll').addEventListener('click', async () => {
    if (!confirm('Sign every account out on every device, including you?')) return;
    await api('/api/admin/signout-everyone', { method: 'POST' }).catch((err) => toast(err.message, 'bad'));
    location.reload();
  });

  // ---------------------------------------------------------------- account
  $('#pwForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/auth/password', { method: 'POST', body: { current: $('#pCur').value, next: $('#pNew').value } });
      $('#pCur').value = '';
      $('#pNew').value = '';
      toast('password changed. other devices were signed out.', 'good');
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  $('#logout').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    location.reload();
  });

  // ---------------------------------------------------------------- start
  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/auth/login', { method: 'POST', body: { username: $('#username').value, password: $('#password').value } });
      $('#password').value = '';
      boot();
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  async function boot() {
    const { user } = await api('/api/auth/me');
    me = user;
    $('#login').classList.toggle('hidden', Boolean(user));
    if (!user) return;
    if (user.role === 'cashier') {
      $('#noAccess').classList.remove('hidden');
      return;
    }
    $('#who').textContent = `${user.name} · ${user.role}`;
    for (const b of document.querySelectorAll('[data-owner]')) b.classList.toggle('hidden', user.role !== 'owner');
    $('#dash').classList.remove('hidden');
    if (started) return;
    started = true;
    poll(async () => {
      try {
        await refresh();
      } catch (err) {
        if (err.status === 401) location.reload();
        throw err;
      }
    }, 10000);
  }

  boot().catch(() => toast('Having trouble connecting.', 'bad'));
})();
