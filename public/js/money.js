/* -----------------------------------------------------------------------
  MONEY
  Profit and break even on the today tab, and the events and other costs
  cards on the settings tab. Only the owner, the developer and anyone with
  the menu & stock privilege see these; the server checks again.
  ------------------------------------------------------------------------ */
(function () {
  'use strict';

  const { $, el, api, money, toast } = PP;
  let view = 'today';
  let data = null;
  let lastLoad = 0;
  let loading = null;
  let lists = { events: [], costs: [] };
  let editingEvent = null; // event id being edited, or null for a new one
  let editingCost = null;
  let how = 'once';

  /* ---------- HELPERS ---------- */
  const cents = (text) => {
    const n = Math.round(parseFloat(String(text).replace(/[^0-9.]/g, '')) * 100);
    return Number.isFinite(n) ? n : NaN;
  };
  const dollars = (c) => (c / 100).toFixed(2);
  const pct = (part, whole) => `${whole > 0 ? Math.max(0, Math.min(100, (part / whole) * 100)) : 0}%`;
  const todayYmd = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  /* ---------- TODAY-DASHBOARD ---------- */
  async function loadToday(force = false) {
    if (loading) return loading;
    if (!force && data && Date.now() - lastLoad < 30000) return;
    loading = (async () => {
      try {
        data = await api(`/api/admin/money?view=${encodeURIComponent(view)}`);
      } catch (err) {
        // The event was removed: back to today.
        if (view !== 'today' && (err.status === 404 || err.status === 400)) {
          view = 'today';
          data = await api('/api/admin/money?view=today');
        } else {
          throw err;
        }
      }
      lastLoad = Date.now();
      render();
    })().finally(() => {
      loading = null;
    });
    return loading;
  }

  function renderSwitch() {
    $('#mSwitch').replaceChildren(
      ...data.switch.map((s) =>
        el('button', {
          type: 'button',
          class: s.key === data.view ? 'on' : '',
          'aria-pressed': String(s.key === data.view),
          text: s.label,
          onclick: () => {
            view = s.key;
            loadToday(true).catch((err) => toast(err.message, 'bad'));
          },
        }),
      ),
    );
  }

  function eventDaysLeft() {
    if (data.kind !== 'event') return 0;
    return data.event.days - data.dayN;
  }

  function renderNumbers() {
    const d = data;
    $('#mTitle').textContent = d.title;
    $('#mTaken').textContent = money(d.takenInCents);
    $('#mTakenSub').textContent =
      d.kind === 'today'
        ? `today, ${plural(d.sales, 'sale', 'sales')}`
        : d.kind === 'event'
          ? `${d.from === d.to ? dayLabel(d.from) : `${dayLabel(d.from)} to ${dayLabel(d.to)}`}${eventDaysLeft() > 0 ? ' so far' : ''}, day ${d.dayN} of ${d.event.days}`
          : 'every sale this month, less refunds';
    $('#mCost').textContent = money(d.stock.outCents);
    $('#mProfit').textContent = money(d.profitCents);
    $('#mMargin').textContent = d.marginPct === null ? 'before other costs' : `${d.marginPct}% of taken in · before other costs`;
    $('#mFree').textContent = d.freeGiven;
    $('#mFreeSub').textContent = d.kind === 'today' ? `${d.poolWaiting} waiting in the pool` : d.kind === 'event' ? 'given out at the event' : 'given out this month';
  }

  function dayLabel(ymd) {
    return new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', timeZone: 'UTC' }).replace('.', '');
  }

  function renderBreakEven() {
    const d = data;
    const b = d.breakEven;
    $('#mBasis').textContent =
      d.kind === 'today'
        ? 'today: stock that went out, other costs and card fees'
        : d.kind === 'event'
          ? `${d.event.name}, ${d.event.when}: everything the event costs so far`
          : 'this month: stock that went out, other costs and card fees';
    const top = Math.max(d.takenInCents, d.toCoverCents);
    $('#mFill').style.width = pct(d.takenInCents, top);
    $('#mFill').classList.toggle('short', !b.reached);
    $('#mLine').style.left = top > 0 ? pct(d.toCoverCents, top) : '100%';
    $('#mBeTaken').textContent = money(d.takenInCents);
    $('#mBeCover').textContent = money(d.toCoverCents);

    let text;
    if (!d.takenInCents && !d.toCoverCents) text = 'nothing to cover yet.';
    else if (b.reached) text = `broke even${b.atLabel ? `${d.kind === 'today' ? ' at' : ' on'} ${b.atLabel}` : ''} ✓  ${money(b.pastCents)} past it`;
    else {
      const left = eventDaysLeft();
      text = `${money(b.shortCents)} to go`;
      if (b.pattiesToGo) text += ` · about ${plural(b.pattiesToGo, 'more patty', 'more patties')}`;
      if (left > 0) text += `, with ${plural(left, 'day', 'days')} left`;
    }
    $('#mBeText').textContent = text;
    $('#mBeText').className = `be-text ${b.reached ? 'ok' : 'short'}`;

    const parts = [`${money(d.stock.outCents)} of stock that went out${d.stock.lostCents ? ` (and ${money(d.stock.lostCents)} lost)` : ''}`];
    for (const o of d.other) parts.push(`${money(o.cents)} ${o.label}`);
    if (d.fees.cents || d.fees.waiting) parts.push(`${money(d.fees.cents)} Stripe card fees`);
    let note = `costs to cover${d.kind === 'today' ? ' today' : ''}: ${parts.join(' + ')}.`;
    if (d.fees.problem === 'permission') note += " card fees can't be read yet: the Stripe key needs Balance transactions: Read.";
    else if (d.fees.waiting) note += ` ${plural(d.fees.waiting, 'card fee is', 'card fees are')} still coming from Stripe.`;
    if (d.kind === 'today' && !b.reached && b.perPattyCents > 0) note += ` one more patty sold brings in ${money(b.perPattyCents)} after its cost.`;
    $('#mBeHow').textContent = note;
  }

  // Bars drawn as SVG: taken in by hour (a day) or by day (an event, a month).
  function renderChart() {
    const bars = data.chart.bars;
    const W = 700;
    const H = 170;
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H + 24}`);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', `taken in by ${data.chart.by}`);
    const top = Math.max(1, ...bars.map((b) => b.cents));
    const slot = W / bars.length;
    const bw = Math.min(44, slot * 0.62);
    const every = bars.length > 20 ? 4 : bars.length > 10 ? 2 : 1;
    const add = (name, attrs, text) => {
      const n = document.createElementNS(NS, name);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
      if (text !== undefined) n.textContent = text;
      svg.appendChild(n);
    };
    bars.forEach((b, i) => {
      const h = (b.cents / top) * (H - 6);
      const x = i * slot + (slot - bw) / 2;
      add('rect', { x: x.toFixed(1), y: (H - h).toFixed(1), width: bw.toFixed(1), height: h.toFixed(1), rx: 3, class: 'bar' }, undefined);
      const t = document.createElementNS(NS, 'title');
      t.textContent = `${b.label}: ${money(b.cents)}`;
      svg.lastChild.appendChild(t);
      if (i % every === 0) add('text', { x: (i * slot + slot / 2).toFixed(1), y: H + 18, 'text-anchor': 'middle', class: 'bar-label' }, b.label);
    });
    add('line', { x1: 0, y1: H, x2: W, y2: H, class: 'axis' });
    $('#mChart').replaceChildren(svg);
    $('#mChartTitle').textContent = `taken in by ${data.chart.by}`;
    $('#mChartNote').textContent = data.kind === 'today' ? 'by the hour each sale was paid.' : `${dayLabel(data.from)} to ${dayLabel(data.to)}.`;
  }

  function renderPaid() {
    const c = data.byChannel;
    const rows = [
      ['cash', c.cash],
      ['scan QR', c.booth],
      ['tap to pay', c.tap],
      ['online', c.online],
    ];
    const top = Math.max(1, ...rows.map((r) => r[1]));
    $('#mPaid').replaceChildren(
      ...rows.map(([label, value]) => {
        const bar = el('i', {});
        bar.style.width = pct(Math.max(0, value), top);
        return el('div', { class: 'hb' }, el('span', { text: label }), el('span', { class: 'hb-track' }, bar), el('b', { text: money(value) }));
      }),
    );
  }

  function renderSold() {
    const s = data.sold;
    const row = (name, qty, sales, cost, sub) =>
      el(
        'tr',
        {},
        el('td', {}, el('b', { text: name }), sub ? el('span', { class: 'small muted block', text: sub }) : ''),
        el('td', { text: String(qty) }),
        el('td', { text: sales === null ? '–' : money(sales) }),
        el('td', { text: cost === null ? '–' : money(cost) }),
        el('td', { class: 'profit-cell', text: sales === null || cost === null ? '–' : money(sales - cost) }),
      );
    const rows = [
      row('patties for the buyer', s.buyer.qty, s.buyer.salesCents, s.buyer.costCents),
      row('patties for the pool', s.pool.qty, s.pool.salesCents, null, 'cost counts when handed out free'),
      row('free patties handed out', data.freeGiven, 0, s.pool.freeCostCents),
      ...s.drinks.map((d) => row(d.name, d.qty, d.salesCents, d.costCents)),
    ];
    if (s.offers && s.offers.cents) rows.push(row('offers given', s.offers.count, -s.offers.cents, 0, 'free drinks and patty prices, taken off the sales above'));
    $('#mSold').replaceChildren(...rows);
  }

  function renderOther() {
    const d = data;
    const when = d.kind === 'today' ? 'today' : d.kind === 'event' ? 'for the event so far' : 'this month';
    const items = d.other.map((o) => el('li', {}, el('span', { text: `${o.label} (${o.amountText})` }), el('b', { text: money(o.cents) })));
    items.push(el('li', {}, el('span', { text: 'Stripe card fees (from Stripe)' }), el('b', { text: money(d.fees.cents) })));
    if (!d.other.length) items.unshift(el('li', { class: 'muted' }, el('span', { text: 'no other costs counted. add rent, wages and fees in settings.' })));
    items.push(el('li', { class: 'hl' }, el('b', { text: `counted ${when}` }), el('b', { text: money(d.otherCents + d.fees.cents) })));
    $('#mOther').replaceChildren(...items);
  }

  function render() {
    if (!data) return;
    renderSwitch();
    renderNumbers();
    renderBreakEven();
    renderChart();
    renderPaid();
    renderSold();
    renderOther();
  }

  /* ---------- SETTINGS-LISTS ---------- */
  async function loadSettings() {
    lists = await api('/api/admin/costs');
    renderEvents();
    renderCosts();
  }

  function renderEvents() {
    const rows = lists.events.map((e) => {
      const own = lists.costs.filter((c) => c.eventId === e.id).map((c) => `${c.amountText} ${c.label}`);
      return el(
        'tr',
        {},
        el('td', {}, el('b', { text: e.name })),
        el('td', { text: `${e.when} · ${plural(e.days, 'day', 'days')}` }),
        el('td', { class: own.length ? '' : 'muted', text: own.length ? own.join(', ') : 'no costs yet' }),
        el('td', { class: 'actions' }, el('button', { class: 'btn small', type: 'button', text: 'edit', onclick: () => openEvent(e) })),
      );
    });
    if (!rows.length) rows.push(el('tr', {}, el('td', { colspan: 4, class: 'muted', text: 'no events yet.' })));
    $('#evRows').replaceChildren(...rows);
  }

  function renderCosts() {
    const rows = lists.costs.map((c) =>
      el(
        'tr',
        {},
        el('td', {}, el('b', { text: c.label })),
        el('td', { text: c.amountText }),
        el('td', { text: c.countedText }),
        el('td', { class: 'actions' }, el('button', { class: 'btn small', type: 'button', text: 'edit', onclick: () => openCost(c) })),
      ),
    );
    rows.push(
      el(
        'tr',
        { class: 'dim' },
        el('td', {}, el('b', { text: 'Stripe card fees' })),
        el('td', { text: 'read from Stripe' }),
        el('td', { text: 'the real fee on each card sale, counted the day of the sale' }),
        el('td', { class: 'actions' }, el('span', { class: 'small muted', text: 'automatic' })),
      ),
    );
    $('#coRows').replaceChildren(...rows);
    $('#coEvent').replaceChildren(
      ...(lists.events.length ? lists.events.map((e) => el('option', { value: String(e.id), text: `${e.name} · ${e.when}` })) : [el('option', { value: '', text: 'add an event first' })]),
    );
  }

  // Something changed: the today numbers are out of date.
  function changed() {
    lastLoad = 0;
    return loadSettings();
  }

  /* ---------- EVENT-FORM ---------- */
  function openEvent(e) {
    editingEvent = e ? e.id : null;
    $('#evFormTitle').textContent = e ? `edit · ${e.name}` : 'add an event';
    $('#evName').value = e ? e.name : '';
    $('#evFirst').value = e ? e.firstDay : todayYmd();
    $('#evLast').value = e ? e.lastDay : todayYmd();
    $('#evRemove').classList.toggle('hidden', !e);
    $('#evForm').classList.remove('hidden');
    $('#evName').focus();
  }
  function closeEvent() {
    editingEvent = null;
    $('#evForm').classList.add('hidden');
  }
  $('#evAdd').addEventListener('click', () => openEvent(null));
  $('#evCancel').addEventListener('click', closeEvent);
  $('#evFirst').addEventListener('change', () => {
    if (!$('#evLast').value || $('#evLast').value < $('#evFirst').value) $('#evLast').value = $('#evFirst').value;
  });
  $('#evForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = { name: $('#evName').value, firstDay: $('#evFirst').value, lastDay: $('#evLast').value };
    try {
      await api(editingEvent ? `/api/admin/events/${editingEvent}` : '/api/admin/events', { method: editingEvent ? 'PATCH' : 'POST', body });
      toast('event saved.', 'good');
      closeEvent();
      await changed();
    } catch (err) {
      toast(err.message, 'bad');
    }
  });
  $('#evRemove').addEventListener('click', async () => {
    const e = lists.events.find((x) => x.id === editingEvent);
    if (!e) return;
    const own = lists.costs.filter((c) => c.eventId === e.id).length;
    if (!confirm(`Remove ${e.name}?${own ? ` Its ${plural(own, 'cost', 'costs')} are removed too.` : ''} Sales stay as they are.`)) return;
    try {
      await api(`/api/admin/events/${e.id}`, { method: 'DELETE' });
      toast('event removed.', 'good');
      closeEvent();
      await changed();
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  /* ---------- COST-FORM ---------- */
  function setHow(next) {
    how = next;
    for (const b of document.querySelectorAll('#coHow [data-how]')) b.setAttribute('aria-pressed', String(b.dataset.how === how));
    $('#coDateField').classList.toggle('hidden', how !== 'once');
    $('#coStartField').classList.toggle('hidden', !['day', 'week', 'month'].includes(how));
    $('#coEventField').classList.toggle('hidden', !['event', 'eventday'].includes(how));
  }
  for (const b of document.querySelectorAll('#coHow [data-how]')) b.addEventListener('click', () => setHow(b.dataset.how));

  function openCost(c) {
    editingCost = c ? c.id : null;
    $('#coFormTitle').textContent = c ? `edit · ${c.label}` : 'add a cost';
    $('#coLabel').value = c ? c.label : '';
    $('#coAmount').value = c ? dollars(c.amountCents) : '';
    $('#coDate').value = (c && c.onDate) || todayYmd();
    $('#coStart').value = (c && c.startsOn) || todayYmd();
    if (c && c.eventId) $('#coEvent').value = String(c.eventId);
    setHow(c ? c.how : 'once');
    $('#coRemove').classList.toggle('hidden', !c);
    $('#coForm').classList.remove('hidden');
    $('#coLabel').focus();
  }
  function closeCost() {
    editingCost = null;
    $('#coForm').classList.add('hidden');
  }
  $('#coAdd').addEventListener('click', () => openCost(null));
  $('#coCancel').addEventListener('click', closeCost);
  $('#coForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const amountCents = cents($('#coAmount').value);
    if (Number.isNaN(amountCents)) return toast('enter the amount, like 35.00', 'bad');
    const body = { label: $('#coLabel').value, amountCents, how };
    if (how === 'once') body.onDate = $('#coDate').value;
    if (['day', 'week', 'month'].includes(how)) body.startsOn = $('#coStart').value;
    if (['event', 'eventday'].includes(how)) body.eventId = Number($('#coEvent').value);
    try {
      await api(editingCost ? `/api/admin/costs/${editingCost}` : '/api/admin/costs', { method: editingCost ? 'PATCH' : 'POST', body });
      toast('cost saved.', 'good');
      closeCost();
      await changed();
    } catch (err) {
      toast(err.message, 'bad');
    }
  });
  $('#coRemove').addEventListener('click', async () => {
    const c = lists.costs.find((x) => x.id === editingCost);
    if (!c || !confirm(`Remove ${c.label}? Break even figures change to match.`)) return;
    try {
      await api(`/api/admin/costs/${c.id}`, { method: 'DELETE' });
      toast('cost removed.', 'good');
      closeCost();
      await changed();
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  window.PPMoney = { today: loadToday, settings: loadSettings };
})();
