/* -----------------------------------------------------------------------
  OFFER-SETTINGS
  The offers card on the settings tab: free drinks (the customer picks
  from the ticked drinks), a patty price (2 for $8.50) or a case price
  (a whole case of one flavour, each drink with its own case). For the owner,
  the developer and anyone with the menu & stock privilege; the server
  checks again.
  ------------------------------------------------------------------------ */
(function () {
  'use strict';

  const { $, el, api, money, toast } = PP;
  let data = { offers: [], drinks: [], events: [], pattyCents: 0 };
  let editing = null; // offer id, or null for a new one
  let kind = 'drinks';
  let repeat = false;
  let when = 'always';
  const ticked = new Set();
  const caseRows = new Map(); // drink id -> { size, price } as typed, for a case deal

  /* ---------- HELPERS ---------- */
  const cents = (text) => {
    const n = Math.round(parseFloat(String(text).replace(/[^0-9.]/g, '')) * 100);
    return Number.isFinite(n) ? n : NaN;
  };
  const whole = (text, fallback) => {
    const n = Number(String(text).trim() || fallback);
    return Number.isInteger(n) ? n : NaN;
  };
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const todayYmd = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const press = (box, attr, value) => {
    for (const b of document.querySelectorAll(`${box} [data-${attr}]`)) b.setAttribute('aria-pressed', String(b.dataset[attr] === String(value)));
  };

  /* ---------- LIST ---------- */
  async function load() {
    data = await api('/api/admin/offers');
    renderList();
  }

  function renderList() {
    const rows = data.offers.map((o) => {
      const sw = el('button', {
        type: 'button',
        class: `offer-switch${o.active ? ' on' : ''}`,
        role: 'switch',
        'aria-checked': String(o.active),
        'aria-label': `${o.name} ${o.active ? 'on' : 'off'}`,
        onclick: async () => {
          try {
            await api(`/api/admin/offers/${o.id}/active`, { method: 'POST', body: { active: !o.active } });
            toast(`${o.name} turned ${o.active ? 'off' : 'on'}.`, 'good');
            await load();
          } catch (err) {
            toast(err.message, 'bad');
          }
        },
      });
      return el(
        'tr',
        { class: o.active ? '' : 'dim' },
        el('td', {}, el('b', { text: o.name }), o.onNow ? el('span', { class: 'tag leaf', text: 'on now' }) : '', o.showNew ? el('span', { class: 'offer-new', text: 'new tag' }) : ''),
        el('td', { text: o.buyText }),
        el('td', { text: o.getText }),
        el('td', { text: o.whenText }),
        el('td', {}, sw),
        el('td', { class: 'actions' }, el('button', { class: 'btn small', type: 'button', text: 'edit', onclick: () => open(o) })),
      );
    });
    if (!rows.length) rows.push(el('tr', {}, el('td', { colspan: 6, class: 'muted', text: 'no offers yet.' })));
    $('#ofRows').replaceChildren(...rows);
    $('#ofEvent').replaceChildren(
      ...(data.events.length ? data.events.map((e) => el('option', { value: String(e.id), text: `${e.name} · ${e.when}` })) : [el('option', { value: '', text: 'add an event first' })]),
    );
  }

  /* ---------- FORM ---------- */
  function renderDrinks() {
    $('#ofDrinks').replaceChildren(
      ...data.drinks.map((d) => {
        const box = el('input', { type: 'checkbox', value: String(d.id) });
        box.checked = ticked.has(d.id);
        box.addEventListener('change', () => {
          if (box.checked) ticked.add(d.id);
          else ticked.delete(d.id);
          say();
        });
        const note = `${money(d.priceCents)}${d.onSale ? (d.stock <= 0 ? ' · sold out' : '') : ' · not on sale'}`;
        return el('label', { class: 'tick' }, box, ` ${d.name} `, el('span', { class: 'muted', text: note }));
      }),
    );
  }

  /* ---------- CASE-DEAL ---------- */
  // One row per drink: tick it, its case size, the price of a whole case.
  function renderCases() {
    $('#ofCases').replaceChildren(
      ...data.drinks.map((d) => {
        const row = caseRows.get(d.id) || { size: d.caseSize ? String(d.caseSize) : '', price: '' };
        caseRows.set(d.id, row);
        const box = el('input', { type: 'checkbox', 'aria-label': `case deal on ${d.name}` });
        box.checked = ticked.has(d.id);
        const size = el('input', { class: 'case-in', inputmode: 'numeric', maxlength: '3', placeholder: '24', value: row.size, 'aria-label': `${d.name} case size` });
        const price = el('input', { class: 'case-in', inputmode: 'decimal', maxlength: '8', placeholder: '36.00', value: row.price, 'aria-label': `${d.name} case price` });
        const saves = el('td', { class: 'case-saves' });
        const tr = el(
          'tr',
          { class: box.checked ? '' : 'dim' },
          el('td', {}, box),
          el('td', {}, d.name, el('span', { class: 'muted', text: ` · ${money(d.priceCents)}${d.onSale ? '' : ' · not on sale'}` })),
          el('td', {}, size),
          el('td', {}, el('span', { class: 'money-input' }, el('span', { 'aria-hidden': 'true', text: '$' }), price)),
          saves,
        );
        const refresh = () => {
          row.size = size.value;
          row.price = price.value;
          const n = whole(size.value, 0);
          const p = cents(price.value);
          const full = n * d.priceCents;
          saves.textContent = n > 1 && !Number.isNaN(p) ? (p < full ? money(full - p) : 'not a deal') : '';
          saves.classList.toggle('bad', !Number.isNaN(p) && n > 1 && p >= full);
          tr.classList.toggle('dim', !box.checked);
          say();
        };
        box.addEventListener('change', () => {
          if (box.checked) ticked.add(d.id);
          else ticked.delete(d.id);
          refresh();
        });
        size.addEventListener('input', refresh);
        price.addEventListener('input', refresh);
        refresh();
        return tr;
      }),
    );
  }

  function setKind(next) {
    kind = next;
    press('#ofKind', 'kind', kind);
    $('#ofDrinksPart').classList.toggle('hidden', kind !== 'drinks');
    $('#ofPricePart').classList.toggle('hidden', kind !== 'price');
    $('#ofCasePart').classList.toggle('hidden', kind !== 'case');
    $('#ofPattiesField').classList.toggle('hidden', kind === 'case');
    say();
  }
  function setRepeat(next) {
    repeat = next;
    press('#ofRepeat', 'repeat', repeat ? 1 : 0);
    say();
  }
  function setWhen(next) {
    when = next;
    press('#ofWhen', 'when', when);
    $('#ofFromField').classList.toggle('hidden', when !== 'dates');
    $('#ofToField').classList.toggle('hidden', when !== 'dates');
    $('#ofEventField').classList.toggle('hidden', when !== 'event');
    say();
  }

  // The sentence under the form, so it's easy to check before saving.
  function say() {
    const n = whole($('#ofPatties').value, 2);
    const okN = Number.isInteger(n) && n > 0;
    const N = okN ? n : 'N';
    $('#ofEvery').textContent = kind === 'case' ? 'for every case' :
      kind === 'price' ? `for every ${N} patties (${okN ? `${2 * n} for ${money(2 * (cents($('#ofPrice').value) || 0))}` : '…'})` : `for every ${N} patties (buy ${okN ? 2 * n : '…'}, get ${2 * (whole($('#ofFreeQty').value, 1) || 1)})`;
    let get;
    if (kind === 'case') {
      const parts = data.drinks
        .filter((d) => ticked.has(d.id))
        .map((d) => {
          const r = caseRows.get(d.id) || {};
          const p = cents(r.price || '');
          return `${r.size || '…'} ${d.name} for ${Number.isNaN(p) ? '$…' : money(p)}`;
        });
      get = parts.length ? parts.join(', ') : '(tick some drinks)';
    } else if (kind === 'price') {
      const p = cents($('#ofPrice').value);
      const normal = okN ? n * data.pattyCents : 0;
      $('#ofPriceNote').textContent = okN ? `instead of ${money(normal)} (${n} × ${money(data.pattyCents)})${!Number.isNaN(p) && p < normal ? ` · saves ${money(normal - p)}` : ''}` : '';
      get = `pay ${Number.isNaN(p) ? '$…' : money(p)} instead of ${okN ? money(normal) : '…'}`;
    } else {
      const q = whole($('#ofFreeQty').value, 1);
      const names = data.drinks.filter((d) => ticked.has(d.id)).map((d) => d.name);
      get = `get ${q === 1 ? '1 free drink' : `${q} free drinks`}: they choose ${names.length ? names.join(', ') : '(tick some drinks)'}`;
    }
    let whenText = 'always';
    if (when === 'dates') whenText = `from ${$('#ofFrom').value || '…'} to ${$('#ofTo').value || '…'}`;
    if (when === 'event') {
      const e = data.events.find((x) => String(x.id) === $('#ofEvent').value);
      whenText = e ? `during ${e.name} (${e.when})` : 'during an event';
    }
    const where = $('#ofRegister').checked && $('#ofOnline').checked ? 'at the register and online' : $('#ofRegister').checked ? 'at the register only' : $('#ofOnline').checked ? 'online only' : 'nowhere yet: tick one';
    $('#ofSay').textContent =
      kind === 'case'
        ? `a whole case of one flavour: ${get}. ${repeat ? 'for every case' : 'one case per sale'}. ${whenText}, ${where}.`
        : `buy ${okN ? plural(n, 'patty', 'patties') : 'N patties'} for themselves, ${get}. ${repeat ? `for every ${N} patties` : 'once per sale'}. ${whenText}, ${where}.`;
  }

  function open(o) {
    editing = o ? o.id : null;
    $('#ofFormTitle').textContent = o ? `edit · ${o.name}` : 'add an offer';
    $('#ofName').value = o ? o.name : '';
    $('#ofPatties').value = o ? String(o.patties) : '2';
    $('#ofFreeQty').value = o && o.freeQty ? String(o.freeQty) : '1';
    $('#ofPrice').value = o && o.priceCents ? (o.priceCents / 100).toFixed(2) : '';
    $('#ofFrom').value = (o && o.fromDay) || todayYmd();
    $('#ofTo').value = (o && o.toDay) || todayYmd();
    if (o && o.eventId) $('#ofEvent').value = String(o.eventId);
    $('#ofRegister').checked = o ? o.atRegister : true;
    $('#ofOnline').checked = o ? o.online : true;
    $('#ofNew').checked = Boolean(o && o.showNew);
    ticked.clear();
    for (const id of (o && o.drinkIds) || []) ticked.add(id);
    caseRows.clear();
    for (const c of (o && o.cases) || []) caseRows.set(c.drinkId, { size: c.size ? String(c.size) : '', price: c.priceCents ? (c.priceCents / 100).toFixed(2) : '' });
    renderDrinks();
    renderCases();
    setKind(o ? o.kind : 'drinks');
    setRepeat(o ? o.repeat : false);
    setWhen(o ? o.when : 'always');
    $('#ofRemove').classList.toggle('hidden', !o);
    $('#ofForm').classList.remove('hidden');
    $('#ofName').focus();
  }
  function close() {
    editing = null;
    $('#ofForm').classList.add('hidden');
  }

  for (const b of document.querySelectorAll('#ofKind [data-kind]')) b.addEventListener('click', () => setKind(b.dataset.kind));
  for (const b of document.querySelectorAll('#ofRepeat [data-repeat]')) b.addEventListener('click', () => setRepeat(b.dataset.repeat === '1'));
  for (const b of document.querySelectorAll('#ofWhen [data-when]')) b.addEventListener('click', () => setWhen(b.dataset.when));
  for (const id of ['#ofPatties', '#ofFreeQty', '#ofPrice', '#ofFrom', '#ofTo']) $(id).addEventListener('input', say);
  for (const id of ['#ofEvent', '#ofRegister', '#ofOnline']) $(id).addEventListener('change', say);
  $('#ofAll').addEventListener('click', () => {
    for (const d of data.drinks) ticked.add(d.id);
    renderDrinks();
    say();
  });
  $('#ofUpTo').addEventListener('click', () => {
    for (const d of data.drinks) if (d.priceCents <= 200) ticked.add(d.id);
    renderDrinks();
    say();
  });
  $('#ofClear').addEventListener('click', () => {
    ticked.clear();
    renderDrinks();
    say();
  });
  $('#ofAdd').addEventListener('click', () => open(null));
  $('#ofCancel').addEventListener('click', close);

  $('#ofForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = {
      name: $('#ofName').value,
      kind,
      patties: whole($('#ofPatties').value, 0),
      repeat,
      when,
      atRegister: $('#ofRegister').checked,
      online: $('#ofOnline').checked,
      showNew: $('#ofNew').checked,
    };
    if (kind === 'drinks') {
      body.freeQty = whole($('#ofFreeQty').value, 1);
      body.drinkIds = [...ticked];
    } else if (kind === 'case') {
      body.cases = data.drinks
        .filter((d) => ticked.has(d.id))
        .map((d) => {
          const r = caseRows.get(d.id) || {};
          return { drinkId: d.id, size: whole(r.size || '', 0), priceCents: cents(r.price || '') };
        });
      const bad = body.cases.find((c) => !(c.size > 1) || Number.isNaN(c.priceCents));
      if (bad) return toast(`enter the case size and case price for ${(data.drinks.find((d) => d.id === bad.drinkId) || {}).name}`, 'bad');
    } else {
      body.priceCents = cents($('#ofPrice').value);
      if (Number.isNaN(body.priceCents)) return toast('enter the price, like 8.50', 'bad');
    }
    if (when === 'dates') {
      body.fromDay = $('#ofFrom').value;
      body.toDay = $('#ofTo').value;
    }
    if (when === 'event') body.eventId = Number($('#ofEvent').value);
    if (editing) body.active = (data.offers.find((o) => o.id === editing) || {}).active !== false;
    try {
      await api(editing ? `/api/admin/offers/${editing}` : '/api/admin/offers', { method: editing ? 'PATCH' : 'POST', body });
      toast('offer saved.', 'good');
      close();
      await load();
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  $('#ofRemove').addEventListener('click', async () => {
    const o = data.offers.find((x) => x.id === editing);
    if (!o || !confirm(`Remove ${o.name}? Past receipts keep it. To keep it for next time, turn it off instead.`)) return;
    try {
      await api(`/api/admin/offers/${o.id}`, { method: 'DELETE' });
      toast('offer removed.', 'good');
      close();
      await load();
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  window.PPOfferSettings = { load };
})();
