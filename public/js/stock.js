// The dashboard's "menu & stock" tab: patty price and stock, drinks, and
// stock history. Everyone on the dashboard can see it; changing anything
// needs the owner, or the menu & stock privilege. The server checks again.
(function () {
  const { $, el, api, money, toast, dateTime } = PP;
  let data = null;
  let me = null;
  // Only one panel open at a time: { key: 'patty' | drink id, kind: 'stock' | 'edit' } or null.
  let open = null;
  let adding = false;

  const cents = (text) => {
    const n = Math.round(parseFloat(String(text).replace(/[^0-9.]/g, '')) * 100);
    return Number.isFinite(n) ? n : NaN;
  };
  const dollars = (c) => (c / 100).toFixed(2);
  const signed = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');
  const btn = (text, onclick, cls = 'btn small') => el('button', { class: cls, type: 'button', text, onclick });
  const lockedBtn = (text) => el('button', { class: 'btn small locked', type: 'button', disabled: true, title: 'needs the menu & stock privilege', text: `🔒 ${text}` });
  const isOpen = (key, kind) => open && open.key === key && open.kind === kind;
  function toggle(key, kind) {
    open = isOpen(key, kind) ? null : { key, kind };
    render();
  }

  // ---------------------------------------------------------------- banner
  function banner() {
    const b = $('#stockBanner');
    let text = '';
    let cls = 'notice';
    if (data.testing) {
      cls = 'notice warn-box';
      text = 'testing access: the owner turned this on for testing. what you change is real, and it is marked testing in stock history.';
    } else if (data.canEdit && me.role !== 'owner') {
      cls = 'notice ok-box';
      text = 'menu & stock privilege: the owner lets you add drinks, change prices and update stock.';
    } else if (!data.canEdit) {
      cls = 'notice info';
      text = me.role === 'developer'
        ? 'view only: the owner can turn on testing access for you in the team tab.'
        : 'view only: you can see prices and stock. ask the owner for the menu & stock privilege to make changes.';
    }
    b.className = `${cls}${text ? '' : ' hidden'}`;
    b.textContent = text;
  }

  // ---------------------------------------------------------------- the "update stock" panel
  // Two modes: stock received (adds to the count) and stock count (sets it).
  function stockPanel({ title, current, unit, url }) {
    let mode = 'received';
    const qty = el('input', { inputmode: 'numeric', placeholder: '0', maxlength: 6 });
    const note = el('input', { maxlength: 200 });
    const label = el('label', {});
    const preview = el('p', { class: 'small muted' });
    const save = el('button', { class: 'btn small ink', type: 'submit', text: 'save', disabled: true });
    const segAdd = el('button', { type: 'button', text: 'update stock' });
    const segSet = el('button', { type: 'button', text: 'stock count' });
    const known = current !== null && current !== undefined;
    const cur = known ? current : 0;

    function update() {
      qty.value = qty.value.replace(/[^0-9]/g, '');
      const n = qty.value === '' ? null : Number(qty.value);
      segAdd.classList.toggle('on', mode === 'received');
      segSet.classList.toggle('on', mode === 'count');
      segAdd.setAttribute('aria-pressed', String(mode === 'received'));
      segSet.setAttribute('aria-pressed', String(mode === 'count'));
      label.textContent = mode === 'received' ? `${unit} received` : `${unit} counted`;
      note.placeholder = mode === 'received' ? 'e.g. Costco run' : 'e.g. 1 dented, thrown out';
      let text;
      let off;
      if (mode === 'received') {
        text = n ? `${cur} in stock now → ${cur + n} after receiving ${n}.` : `${known ? cur : 'not counted yet, so 0'} in stock now. type how many you received.`;
        off = !n;
      } else if (n === null) {
        text = known ? `the app says ${cur}. type how many you counted.` : 'not counted yet. type how many you counted to start tracking.';
        off = true;
      } else if (known && n === cur) {
        text = `you counted ${n}, the same as the app. nothing to change.`;
        off = true;
      } else {
        text = known ? `the app says ${cur}. you counted ${n}, so the count changes by ${signed(n - cur)}.` : `the count starts at ${n}.`;
        off = false;
      }
      preview.textContent = text;
      save.disabled = off;
    }
    segAdd.addEventListener('click', () => {
      mode = 'received';
      qty.value = '';
      update();
    });
    segSet.addEventListener('click', () => {
      mode = 'count';
      qty.value = '';
      update();
    });
    qty.addEventListener('input', update);

    const id = `q${Math.random().toString(36).slice(2, 8)}`;
    qty.id = id;
    note.id = `${id}n`;
    label.setAttribute('for', id);
    const form = el(
      'form',
      { class: 'stock-panel stack' },
      el('b', { class: 'panel-title', text: `update stock · ${title}` }),
      el('div', { class: 'seg', role: 'group', 'aria-label': 'how to update' }, segAdd, segSet),
      el('div', { class: 'qty-grid' }, el('div', { class: 'field' }, label, qty), el('div', { class: 'field' }, el('label', { for: `${id}n`, text: 'note (optional)' }), note)),
      preview,
      el('div', { class: 'row' }, save, btn('cancel', () => toggle(open.key, open.kind))),
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (save.disabled) return;
      save.disabled = true;
      try {
        const r = await api(url, { method: 'POST', body: { mode, qty: Number(qty.value), note: note.value } });
        toast(`saved. ${title} now ${r.stock}.`, 'good');
        open = null;
        await load(me);
      } catch (err) {
        toast(err.message, 'bad');
        save.disabled = false;
      }
    });
    update();
    setTimeout(() => qty.focus(), 0);
    return form;
  }

  // ---------------------------------------------------------------- the "edit drink" panel
  function editPanel(d) {
    const field = (labelText, value, { locked = false, numeric = false } = {}) => {
      const id = `e${Math.random().toString(36).slice(2, 8)}`;
      const input = el('input', { id, value, readonly: locked || null, class: locked ? 'locked' : null, inputmode: numeric ? 'numeric' : null });
      const wrap = el('div', { class: 'field' }, el('label', { for: id, text: labelText }), input);
      if (locked) wrap.append(el('span', { class: 'small muted', text: '🔒 locked after the first sale' }));
      return { input, wrap };
    };
    const brand = field('brand', d.brand, { locked: d.locked });
    const flavour = field('flavour', d.flavour, { locked: d.locked });
    const price = field('price (dollars)', dollars(d.priceCents));
    const warn = field('warn me at', String(d.warnAt), { numeric: true });
    const save = el('button', { class: 'btn small ink', type: 'submit', text: 'save', disabled: true });
    const changes = () => {
      const body = {};
      if (!d.locked && brand.input.value.trim() !== d.brand) body.brand = brand.input.value;
      if (!d.locked && flavour.input.value.trim() !== d.flavour) body.flavour = flavour.input.value;
      if (cents(price.input.value) !== d.priceCents) body.priceCents = cents(price.input.value);
      if (Number(warn.input.value) !== d.warnAt) body.warnAt = Number(warn.input.value);
      return body;
    };
    const blank = () => !brand.input.value.trim() || !flavour.input.value.trim() || !price.input.value.trim() || warn.input.value === '';
    const update = () => {
      warn.input.value = warn.input.value.replace(/[^0-9]/g, '');
      save.disabled = blank() || !Object.keys(changes()).length;
    };
    for (const f of [brand, flavour, price, warn]) f.input.addEventListener('input', update);

    const note = d.sold
      ? `${d.sold} sold so far, so the brand and flavour stay as they are and it can't be deleted. selling a new flavour? add it as a new drink. to stop selling this one, untick on sale. a new price only applies to new sales.`
      : d.locked
        ? "someone is paying for it online right now, so the brand and flavour stay as they are and it can't be deleted for the moment. untick on sale to hide it."
        : 'no sales yet, so you can change anything here, or delete it.';
    const actions = el('div', { class: 'row' }, save, btn('cancel', () => toggle(d.id, 'edit')));
    if (!d.locked) {
      actions.append(
        btn(
          'delete drink',
          async () => {
            if (!confirm(`Delete ${d.brand} ${d.flavour}? It has no sales, so nothing else changes.`)) return;
            try {
              await api(`/api/admin/menu/drinks/${d.id}`, { method: 'DELETE' });
              toast('drink deleted.', 'good');
              open = null;
              await load(me);
            } catch (err) {
              toast(err.message, 'bad');
            }
          },
          'btn small danger push-right',
        ),
      );
    }
    const form = el(
      'form',
      { class: 'stock-panel stack' },
      el('b', { class: 'panel-title', text: `edit · ${d.brand} ${d.flavour}` }),
      el('div', { class: 'edit-grid four' }, brand.wrap, flavour.wrap, price.wrap, warn.wrap),
      el('p', { class: 'small muted', text: note }),
      actions,
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = changes();
      if (Number.isNaN(body.priceCents)) return toast('enter a price like 2.00', 'bad');
      try {
        await api(`/api/admin/menu/drinks/${d.id}`, { method: 'PATCH', body });
        toast('saved.', 'good');
        open = null;
        await load(me);
      } catch (err) {
        toast(err.message, 'bad');
      }
    });
    return form;
  }

  // ---------------------------------------------------------------- render
  function tag(d) {
    if (!d.onSale) return el('span', { class: 'tag muted-tag', text: 'hidden from customers' });
    if (d.stock <= 0) return el('span', { class: 'tag out', text: 'sold out' });
    if (d.stock <= d.warnAt) return el('span', { class: 'tag low', text: `low · alert at ${d.warnAt}` });
    return el('span', { class: 'tag in', text: 'in stock' });
  }

  function renderPatty() {
    const p = data.patty;
    const counted = p.stock !== null;
    $('#pStock').textContent = counted ? p.stock : '–';
    $('#pStockLabel').textContent = counted ? 'in stock at the booth' : 'not counted yet: do a stock count to start tracking';
    $('#pPool').textContent = p.poolWaiting;
    $('#pLeft').textContent = counted ? `${p.left} left to sell` : '';
    if (document.activeElement !== $('#pPrice')) $('#pPrice').value = dollars(p.priceCents);
    if (document.activeElement !== $('#pWarn')) $('#pWarn').value = p.warn;
    $('#pPrice').readOnly = !data.canEdit;
    $('#pWarn').readOnly = !data.canEdit;
    $('#pattySaveRow').classList.toggle('hidden', !data.canEdit);
    const opened = isOpen('patty', 'stock');
    $('#pStockActions').replaceChildren(
      data.canEdit ? el('button', { class: 'btn small', type: 'button', text: 'update stock', disabled: opened, onclick: () => toggle('patty', 'stock') }) : lockedBtn('update stock'),
    );
    $('#pStockPanel').replaceChildren(opened ? stockPanel({ title: 'patties', current: p.stock, unit: 'patties', url: '/api/admin/menu/patty/stock' }) : '');
  }

  function renderDrinks() {
    $('#addDrinkSlot').replaceChildren(
      data.canEdit
        ? el('button', { class: 'btn small amber', type: 'button', text: '+ add a drink', disabled: adding, onclick: () => setAdding(true) })
        : lockedBtn('add a drink'),
    );
    $('#addDrinkForm').classList.toggle('hidden', !(adding && data.canEdit));
    $('#brandList').replaceChildren(...data.brands.map((b) => el('option', { value: b })));

    const rows = [];
    if (!data.drinks.length) rows.push(el('tr', {}, el('td', { colspan: 6, class: 'muted', text: 'no drinks yet. add one to start selling drinks.' })));
    for (const d of data.drinks) {
      const onSale = el('input', { type: 'checkbox', checked: d.onSale, disabled: !data.canEdit, 'aria-label': `${d.brand} ${d.flavour} on sale` });
      onSale.addEventListener('change', async () => {
        try {
          await api(`/api/admin/menu/drinks/${d.id}`, { method: 'PATCH', body: { onSale: onSale.checked } });
          toast(onSale.checked ? 'back on sale.' : 'taken off sale. customers no longer see it.', 'good');
          await load(me);
        } catch (err) {
          toast(err.message, 'bad');
          onSale.checked = d.onSale;
        }
      });
      const stockOpen = isOpen(d.id, 'stock');
      const editOpen = isOpen(d.id, 'edit');
      const actions = data.canEdit
        ? [
            el('button', { class: 'btn small', type: 'button', text: 'update stock', disabled: stockOpen, onclick: () => toggle(d.id, 'stock') }),
            el('button', { class: 'btn small', type: 'button', text: 'edit', disabled: editOpen, onclick: () => toggle(d.id, 'edit') }),
          ]
        : [lockedBtn('update stock'), lockedBtn('edit')];
      rows.push(
        el(
          'tr',
          { class: d.onSale ? '' : 'dim' },
          el('td', {}, el('b', { text: d.brand })),
          el('td', { text: d.flavour }),
          el('td', { text: money(d.priceCents) }),
          el('td', {}, el('span', { class: 'stock-count', text: String(d.stock) }), ' ', tag(d)),
          el('td', {}, el('label', { class: 'check' }, onSale, ' on sale')),
          el('td', { class: 'actions' }, el('span', { class: 'row' }, ...actions)),
        ),
      );
      if (stockOpen || editOpen) {
        const panel = stockOpen ? stockPanel({ title: `${d.brand} ${d.flavour}`, current: d.stock, unit: 'drinks', url: `/api/admin/menu/drinks/${d.id}/stock` }) : editPanel(d);
        rows.push(el('tr', { class: 'panel-row' }, el('td', { colspan: 6 }, panel)));
      }
    }
    $('#drinkRows').replaceChildren(...rows);
  }

  function renderHistory() {
    const what = { received: 'received', count: 'stock count', added: 'new drink', refund: 'refund', sale: 'sold', pickup: 'picked up', free: 'free patty' };
    $('#stockHistory').replaceChildren(
      ...(data.history.length
        ? data.history.map((h) => {
            const amount = h.kind === 'count' ? `stock count ${h.after - h.delta} → ${h.after} ${h.item}` : `${signed(h.delta)} ${h.item}`;
            const parts = h.kind === 'count' ? [] : [what[h.kind] || h.kind];
            if (h.after === 0 && h.kind !== 'count') parts.push('now sold out');
            if (h.note) parts.push(`"${h.note}"`);
            return el(
              'li',
              {},
              el('span', {}, el('b', { text: amount }), parts.length ? ` · ${parts.join(' · ')}` : '', h.testing ? el('span', { class: 'tag low', text: 'testing' }) : ''),
              el('span', { class: 'muted', text: [h.actor, dateTime(h.at)].filter(Boolean).join(' · ') }),
            );
          })
        : [el('li', { class: 'muted', text: 'nothing yet.' })]),
    );
  }

  function render() {
    banner();
    renderPatty();
    renderDrinks();
    renderHistory();
  }

  // ---------------------------------------------------------------- patty price and warning
  $('#pattyForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const priceCents = cents($('#pPrice').value);
    if (Number.isNaN(priceCents)) return toast('enter a price like 5.00', 'bad');
    try {
      await api('/api/admin/menu/patty', { method: 'PATCH', body: { priceCents, warn: Number($('#pWarn').value) } });
      toast('patties saved.', 'good');
      await load(me);
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  // ---------------------------------------------------------------- add a drink
  function setAdding(on) {
    adding = on;
    if (!on) for (const id of ['#aBrand', '#aFlav', '#aPrice', '#aStock', '#aWarn']) $(id).value = '';
    render();
    if (on) $('#aBrand').focus();
  }
  $('#aCancel').addEventListener('click', () => setAdding(false));
  $('#addDrinkForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const priceCents = cents($('#aPrice').value);
    if (Number.isNaN(priceCents)) return toast('enter a price like 2.00', 'bad');
    try {
      await api('/api/admin/menu/drinks', {
        method: 'POST',
        body: {
          brand: $('#aBrand').value,
          flavour: $('#aFlav').value,
          priceCents,
          stock: Number($('#aStock').value || 0),
          warnAt: $('#aWarn').value === '' ? 6 : Number($('#aWarn').value),
        },
      });
      toast('drink added.', 'good');
      setAdding(false);
      await load(me);
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  async function load(user) {
    me = user;
    data = await api('/api/admin/menu');
    render();
  }

  window.PPStock = { load };
})();
