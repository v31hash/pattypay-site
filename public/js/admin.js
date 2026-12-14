(function () {
  const { $, el, api, money, toast, poll, dateTime, activityLine } = PP;
  let me = null;
  let can = {};
  let formDirty = false;
  let started = false;
  let inviteDays = 3;

  // ---------------------------------------------------------------- tabs
  for (const b of document.querySelectorAll('#tabs button')) {
    b.addEventListener('click', () => showTab(b.dataset.tab));
  }
  function showTab(name) {
    for (const b of document.querySelectorAll('#tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
    for (const p of document.querySelectorAll('[data-panel]')) p.classList.toggle('hidden', p.dataset.panel !== name);
    if (name === 'team') loadTeam().catch((err) => toast(err.message, 'bad'));
    if (name === 'system') loadSystem().catch((err) => toast(err.message, 'bad'));
    if (name === 'account') fillProfile();
  }
  // Hide what this role can't use (the server checks again on every call).
  function applyAbilities() {
    for (const node of document.querySelectorAll('[data-can]')) node.classList.toggle('hidden', !can[node.dataset.can]);
  }

  // ---------------------------------------------------------------- today
  function render(d) {
    me = { ...me, ...d.me };
    can = d.can;
    applyAbilities();
    const cur = d.currency;
    $('#tAvail').textContent = d.pool.available;
    $('#tHeld').textContent = d.pool.held;
    $('#tGifted').textContent = d.today.gifted;
    $('#tClaimed').textContent = d.today.claimed;
    $('#tPickups').textContent = d.today.pickups;
    $('#tRaised').textContent = money(d.today.raisedCents, cur);

    const hints = [];
    if (!d.me.email) hints.push('add your email under account, so you can get password reset links.');
    if (d.paymentsReady && !d.settings.onlinePayments) hints.push('stripe is connected. turn on online orders in settings when you are ready.');
    if (!d.paymentsReady && can.system) hints.push('online orders need stripe keys. see the system tab.');
    $('#hints').classList.toggle('hidden', !hints.length);
    $('#hints').replaceChildren(el('h3', { text: 'to do' }), ...hints.map((h) => el('p', { class: 'small', text: h })));

    $('#activity').replaceChildren(...d.activity.map((a) => el('li', {}, el('span', { text: activityLine(a, cur) }), el('span', { class: 'muted', text: dateTime(a.at) }))));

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

  async function loadTeam() {
    const t = await api('/api/admin/team');
    inviteDays = t.inviteDays;
    for (const n of document.querySelectorAll('[data-invite-days]')) n.textContent = inviteDays;

    $('#users').replaceChildren(
      ...t.users.map((u) => {
        const actions = el('span', { class: 'row' });
        // Inline edit form for name and email, opened by the "edit" button.
        const editForm = el('form', { class: 'edit-form hidden' });
        if (can.teamManage && !u.you) {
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
            el('div', { class: 'row' }, el('button', { class: 'btn small ink', type: 'submit', text: 'save' }), smallBtn('cancel', () => editForm.classList.add('hidden'))),
          );
          editForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
              await api(`/api/admin/users/${u.id}`, { method: 'PATCH', body: { firstName: f1.input.value, lastName: f2.input.value, email: f3.input.value } });
              toast('saved.', 'good');
              loadTeam();
            } catch (err) {
              toast(err.message, 'bad');
            }
          });
          actions.append(
            smallBtn('edit', () => {
              editForm.classList.toggle('hidden');
              if (!editForm.classList.contains('hidden')) f1.input.focus();
            }),
          );
        }
        if (can.teamManage && !u.you) {
          const sel = el('select', { 'aria-label': `role for ${nameOf(u)}` }, ...ROLE_ORDER.map((r) => el('option', { value: r, selected: r === u.role, text: r })));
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
        if (can.teamManage && !u.you) {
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
        }
        const details = [u.email || 'no email yet', `username: ${u.username}`];
        if (u.mustChangePassword) details.push('starting password not changed yet');
        return el(
          'li',
          { class: 'wrap-actions' },
          el(
            'span',
            {},
            el('b', { text: nameOf(u) }),
            ` · ${u.role}${u.you ? ' (you, edit under account)' : ''}${u.active ? '' : ' · paused'}`,
            el('span', { class: 'small muted block', text: details.join(' · ') }),
          ),
          actions,
          editForm,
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
  function updateAddForm() {
    const invite = $('#addForm').how.value === 'invite';
    $('#createFields').classList.toggle('hidden', invite);
    $('#inviteRules').classList.toggle('hidden', !invite);
    $('#addGo').textContent = invite ? 'send invite' : 'create account';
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

  // ---------------------------------------------------------------- system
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
      ['your address, as the server sees it', `${s.visitor.yourIp}${s.visitor.looksLocal ? ' (problem: check TRUST_PROXY)' : ' (good)'}`],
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

  // ---------------------------------------------------------------- account
  function fillProfile() {
    $('#pFirst').value = me.firstName || '';
    $('#pLast').value = me.lastName || '';
    $('#pEmail').value = me.email || '';
    $('#pUser').value = me.username || '';
  }

  $('#profileForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/auth/profile', { method: 'PATCH', body: { firstName: $('#pFirst').value, lastName: $('#pLast').value, email: $('#pEmail').value } });
      me = (await api('/api/auth/me')).user;
      $('#who').textContent = `${me.name} · ${me.role}`;
      toast('details saved.', 'good');
      refresh().catch(() => {});
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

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
      const r = await api('/api/auth/login', { method: 'POST', body: { username: $('#username').value, password: $('#password').value } });
      $('#password').value = '';
      if (r.mustChangePassword) return location.assign('/new-password?next=/admin');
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
    if (user.mustChangePassword) return location.assign('/new-password?next=/admin');
    if (user.role === 'cashier') {
      $('#noAccess').classList.remove('hidden');
      return;
    }
    $('#who').textContent = `${user.name} · ${user.role}`;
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
