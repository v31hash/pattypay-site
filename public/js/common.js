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
    pickup: 'online order picked up',
    adjust: 'pool corrected',
    refund: 'refunded',
    note: 'note',
    settings: 'settings changed',
    account: 'accounts',
    signin: 'signed in',
  };
  PP.activityLine = (a, currency, { showMoney = true } = {}) => {
    const parts = [ACTIVITY[a.type] || a.type];
    if (a.code) parts.push(a.code);
    let line = parts.join(' · ');
    if (a.patties_delta) line += ` (${a.patties_delta > 0 ? '+' : ''}${a.patties_delta})`;
    if (showMoney && a.cents) line += ` · ${PP.money(a.cents, currency)}`;
    if (a.actor) line += ` · ${a.actor}${a.actor_role === 'developer' ? ' (developer)' : ''}`;
    if (a.note && a.type !== 'signin' && showMoney) line += ` · ${a.note}`;
    return line;
  };

  window.PP = PP;
})();
