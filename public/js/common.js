/* -----------------------------------------------------------------------
  SHARED-HELPERS
  ------------------------------------------------------------------------ */
// Shared helpers. Server text always goes in with textContent (never
// innerHTML), so names and codes can't inject markup.
(function () {
  const PP = {};

  PP.$ = (sel, root = document) => root.querySelector(sel);

  PP.el = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c != null) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return node;
  };

  PP.money = (cents, currency = 'cad') =>
    new Intl.NumberFormat('en-CA', { style: 'currency', currency: currency.toUpperCase() }).format((cents || 0) / 100).replace('CA$', '$');

  PP.plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  PP.time = (iso) => new Date(iso).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' });
  PP.dateTime = (iso) => new Date(iso).toLocaleString('en-CA', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  // JSON fetch with friendly errors.
  PP.api = async (path, { method = 'GET', body } = {}) => {
    const res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let data = {};
    try {
      data = await res.json();
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      // Signed in with a starting password: choose a new one first.
      if (data.mustChangePassword && !location.pathname.startsWith('/new-password')) {
        location.assign(`/new-password?next=${encodeURIComponent(location.pathname)}`);
      }
      const err = new Error(data.error || `Something went wrong (${res.status}).`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  };

  let toastTimer;
  PP.toast = (msg, kind = '') => {
    let t = PP.$('#toast');
    if (!t) {
      t = PP.el('div', { id: 'toast', class: 'toast', role: 'status', 'aria-live': 'polite' });
      document.body.append(t);
    }
    t.className = `toast ${kind}`;
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 4500);
  };

  // Screens refresh themselves by asking the server every few seconds.
  // Paused while the tab is hidden, so idle phones don't use data.
  PP.poll = (fn, ms) => {
    const dot = PP.$('[data-live]');
    let timer = null;
    const tick = async () => {
      clearTimeout(timer);
      try {
        await fn();
        if (dot) dot.className = 'live ok';
      } catch {
        if (dot) dot.className = 'live off';
      }
      if (!document.hidden) timer = setTimeout(tick, ms);
    };
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) tick();
    });
    tick();
    return tick;
  };

  // A - n + control. onChange(n) after every change.
  PP.stepper = (root, { min = 0, max = 10, value = 0, onChange }) => {
    const out = PP.$('output', root);
    const [minus, plus] = root.querySelectorAll('button');
    const s = {
      value,
      max,
      set(n) {
        s.value = Math.max(min, Math.min(s.max, n));
        out.textContent = String(s.value);
        minus.disabled = s.value <= min;
        plus.disabled = s.value >= s.max;
        if (onChange) onChange(s.value);
      },
      setMax(m) {
        s.max = m;
        s.set(s.value);
      },
    };
    minus.addEventListener('click', () => s.set(s.value - 1));
    plus.addEventListener('click', () => s.set(s.value + 1));
    s.set(value);
    return s;
  };

  PP.confetti = (n = 60) => {
    const box = PP.el('div', { class: 'confetti', 'aria-hidden': 'true' });
    const colors = ['#F4A62A', '#FFD27A', '#231A14', '#FFF1D6', '#E9A64E'];
    for (let i = 0; i < n; i++) {
      const p = PP.el('i');
      p.style.left = `${Math.random() * 100}%`;
      p.style.background = colors[i % colors.length];
      p.style.animationDelay = `${Math.random() * 0.8}s`;
      p.style.animationDuration = `${1.8 + Math.random() * 1.6}s`;
      box.append(p);
    }
    document.body.append(box);
    setTimeout(() => box.remove(), 4500);
  };

  // One line of the activity list, e.g. "free patty given · K7QP (-1) · Jordan Lee".
  const ACTIVITY = {
    gift: 'gifted to the pool',
    sale: 'sold',
    redeem: 'free patty given',
    freesent: 'free code emailed',
    qrcancel: 'QR cancelled',
    tapcancel: 'tap sale cancelled',
    taplink: 'tap payment linked by hand',
    putback: 'put back in the pool',
    pickup: 'online order picked up',
    adjust: 'pool corrected',
    refund: 'refunded',
    note: 'note',
    settings: 'settings changed',
    account: 'accounts',
    signin: 'signed in',
  };
  PP.activityLine = (a, currency, { showMoney = true } = {}) => {
    let label = ACTIVITY[a.type] || a.type;
    if (a.type === 'sale' && a.channel === 'booth') label = 'sold by QR';
    if (a.type === 'sale' && a.channel === 'tap') label = 'sold by tap';
    if (a.type === 'redeem' && a.note === 'counter') label = 'free patty given at the counter';
    const parts = [label];
    if (a.receipt_no) parts.push(`R-${a.receipt_no}`);
    if (a.code) parts.push(a.code);
    let line = parts.join(' · ');
    if (a.patties_delta) line += ` (${a.patties_delta > 0 ? '+' : ''}${a.patties_delta})`;
    if (showMoney && a.cents) line += ` · ${PP.money(a.cents, currency)}`;
    if (a.actor) line += ` · ${a.actor}${a.actor_role === 'developer' ? ' (developer)' : ''}`;
    if (a.gift_receipt_no) line += ` · gift from R-${a.gift_receipt_no}`;
    if (a.note && !['signin', 'redeem', 'qrcancel', 'tapcancel', 'taplink'].includes(a.type) && showMoney) line += ` · ${a.note}`;
    if ((a.type === 'qrcancel' || a.type === 'tapcancel') && a.note === 'timed out') line += ' · ran out of time';
    return line;
  };

  /* ---------- SIGNED-IN ---------- */
  // Team pages call this first. Not signed in: off to /login, then back here.
  PP.signedIn = async () => {
    const { user } = await PP.api('/api/auth/me');
    const here = location.pathname + location.hash;
    if (!user) {
      location.replace(`/login?next=${encodeURIComponent(here)}`);
      return new Promise(() => {}); // page is leaving
    }
    if (user.mustChangePassword) {
      location.replace(`/new-password?next=${encodeURIComponent(here)}`);
      return new Promise(() => {});
    }
    return user;
  };

  PP.signOut = async () => {
    await PP.api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    location.assign('/login');
  };

  /* ---------- MENU ---------- */
  // One menu for every team page. It only lists what this person can use;
  // the server still checks every page and action.
  //   const menu = PP.menu(user, 'register');  menu.setCurrent('admin');
  PP.menu = (user, current) => {
    const can = user.can || {};
    // The dashboard has its own tabs, so the menu links to it once.
    const work = [{ key: 'register', text: 'register', href: '/register' }];
    if (can.dashboard) work.push({ key: 'admin', text: 'admin', note: 'the dashboard', href: '/admin' });
    const account = { key: 'account', text: 'my account', note: 'name, email, password', href: can.dashboard ? '/admin#account' : '/account' };
    const customer = [
      { text: 'order page', href: '/', external: true },
      { text: 'free patty page', href: '/free', external: true },
    ];

    const items = new Map();
    const link = (it) => {
      const a = PP.el(
        'a',
        { class: 'menu-item', href: it.href, target: it.external ? '_blank' : null, rel: it.external ? 'noopener' : null },
        PP.el('span', { text: it.text }),
        PP.el('span', { class: 'menu-note', text: it.external ? '↗' : it.note || '' }),
      );
      if (it.key) items.set(it.key, a);
      a.addEventListener('click', () => close());
      return a;
    };
    const group = (title) => PP.el('div', { class: 'menu-group', text: title });
    const signOut = PP.el('button', { class: 'menu-item menu-signout', type: 'button', text: 'sign out', onclick: PP.signOut });

    const panel = PP.el(
      'nav',
      { class: 'menu-panel', id: 'menuPanel', 'aria-label': 'Menu', hidden: true },
      group('work'),
      work.map(link),
      PP.el('div', { class: 'menu-sep' }),
      group('you'),
      link(account),
      PP.el('div', { class: 'menu-sep' }),
      group('customer pages'),
      customer.map(link),
      PP.el('div', { class: 'menu-sep' }),
      signOut,
    );
    const button = PP.el('button', { class: 'menu-btn', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'menuPanel', text: 'menu' });
    const box = PP.el('div', { class: 'menu' }, button, panel);

    function open() {
      panel.hidden = false;
      button.setAttribute('aria-expanded', 'true');
    }
    function close() {
      panel.hidden = true;
      button.setAttribute('aria-expanded', 'false');
    }
    button.addEventListener('click', () => (panel.hidden ? open() : close()));
    document.addEventListener('click', (e) => {
      if (!box.contains(e.target)) close();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !panel.hidden) {
        close();
        button.focus();
      }
    });

    function setCurrent(key) {
      for (const [k, a] of items) {
        a.classList.toggle('current', k === key);
        if (k === key) a.setAttribute('aria-current', 'page');
        else a.removeAttribute('aria-current');
      }
    }
    setCurrent(current);
    (PP.$('.top .row') || PP.$('.top')).append(box);
    return { setCurrent, close };
  };

  /* ---------- YOUR-ACCOUNT ---------- */
  // The "your details" and "change your password" forms, used on the
  // dashboard's account tab and on /account. onSaved(user) after a save.
  PP.accountForms = (user, onSaved) => {
    const fill = (u) => {
      PP.$('#pFirst').value = u.firstName || '';
      PP.$('#pLast').value = u.lastName || '';
      PP.$('#pEmail').value = u.email || '';
      PP.$('#pUser').value = u.username || '';
    };
    fill(user);
    PP.$('#profileForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await PP.api('/api/auth/profile', { method: 'PATCH', body: { firstName: PP.$('#pFirst').value, lastName: PP.$('#pLast').value, email: PP.$('#pEmail').value } });
        const fresh = (await PP.api('/api/auth/me')).user;
        fill(fresh);
        PP.toast('details saved.', 'good');
        if (onSaved) onSaved(fresh);
      } catch (err) {
        PP.toast(err.message, 'bad');
      }
    });
    PP.$('#pwForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await PP.api('/api/auth/password', { method: 'POST', body: { current: PP.$('#pCur').value, next: PP.$('#pNew').value } });
        PP.$('#pCur').value = '';
        PP.$('#pNew').value = '';
        PP.toast('password changed. other devices were signed out.', 'good');
      } catch (err) {
        PP.toast(err.message, 'bad');
      }
    });
    return { fill };
  };

  window.PP = PP;
})();
