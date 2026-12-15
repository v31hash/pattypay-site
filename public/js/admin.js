(function () {
  const { $, el, api, money, toast, poll, dateTime, activityLine } = PP;
  let me = null;
  let can = {};
  let formDirty = false;
  let started = false;
  let inviteDays = 3;
  let menu = null;
  let account = null;
  const TABS = ['today', 'orders', 'settings', 'pool', 'team', 'system', 'account'];

  // ---------------------------------------------------------------- tabs
  // The tab is kept in the address (/admin#orders), so the menu, the back
  // button and bookmarks open the right one.
  for (const b of document.querySelectorAll('#tabs button')) {
    b.addEventListener('click', () => {
      history.replaceState(null, '', `#${b.dataset.tab}`);
      showTab(b.dataset.tab);
    });
  }
  window.addEventListener('hashchange', () => showTab(tabFromHash()));
  function tabFromHash() {
    const name = location.hash.slice(1);
    const tab = document.querySelector(`#tabs button[data-tab="${TABS.includes(name) ? name : 'today'}"]`);
    return tab && !tab.classList.contains('hidden') ? tab.dataset.tab : 'today';
  }
  function showTab(name) {
    if (menu) menu.setCurrent(name);
    for (const b of document.querySelectorAll('#tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
    for (const p of document.querySelectorAll('[data-panel]')) p.classList.toggle('hidden', p.dataset.panel !== name);
    if (name === 'team') loadTeam().catch((err) => toast(err.message, 'bad'));
    if (name === 'system') loadSystem().catch((err) => toast(err.message, 'bad'));
    if (name === 'account' && account) account.fill(me);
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
        // Inline edit form for name and email, opened by the "edit" button.
        const editForm = el('form', { class: 'edit-form hidden' });
        const delBox = u.canDelete ? deleteBox(u) : null;
        const openOnly = (box) => {
          const opening = box.classList.contains('hidden');
          for (const b of [editForm, delBox]) if (b) b.classList.add('hidden');
          box.classList.toggle('hidden', !opening);
          return opening;
        };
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
              if (openOnly(editForm)) f1.input.focus();
            }),
          );
        } else if (viewOnly && !u.you) {
          actions.append(lockedBtn('edit'));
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
        } else if (viewOnly && !u.you) {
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
        } else if (viewOnly && !u.you) {
          actions.append(lockedBtn('pause'));
        }
        if (delBox) {
          actions.append(el('button', { class: 'btn small danger', type: 'button', text: 'delete', onclick: () => openOnly(delBox) }));
        } else if (viewOnly && !u.you) {
          actions.append(lockedBtn('delete'));
        }
        const details = [u.email || 'no email yet', `username: ${u.username}`];
        if (u.mustChangePassword && can.teamSeeAll) details.push('starting password not changed yet');
        return el(
          'li',
          { class: 'wrap-actions' },
          el(
            'span',
            {},
            el('b', { text: nameOf(u) }),
            ` · ${u.role}${u.you ? youNote() : ''}${u.active ? '' : ' · paused'}`,
            el('span', { class: 'small muted block', text: details.join(' · ') }),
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

  // ---------------------------------------------------------------- start
  async function boot() {
    const user = await PP.signedIn();
    // Cashiers don't have the dashboard: the register is their page.
    if (!user.can.dashboard) return location.replace('/register');
    me = user;
    can = user.can;
    applyAbilities();
    $('#who').textContent = `${user.name} · ${user.role}`;
    menu = PP.menu(user, 'today');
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
