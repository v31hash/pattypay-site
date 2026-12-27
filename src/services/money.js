/* -----------------------------------------------------------------------
  MONEY
  ------------------------------------------------------------------------ */
// Profit and break even for the today tab, and the events and other costs
// behind them (settings tab). Only the owner, the developer and anyone
// with the menu & stock privilege get here (see routes/admin.js).
//
//   taken in        every sale paid in the period, less refunds
//   cost out        what the stock that went out cost (sold, picked up,
//                   given free), at each item's average cost
//   lost            stock missing in stock counts, at average cost
//   other costs     rent, wages, fees, supplies: a day's share of each
//   card fees       Stripe's real fee on each card sale
//   break even      taken in >= all of the above, for the period so far
//
// Days are the booth's days (config.timezone). Money is in cents.
const config = require('../config');
const { query } = require('../db');
const { HttpError, localYmd, addDays, daysBetween, startUtcOf } = require('../lib/util');
const { getSettings } = require('../lib/settings');
const stock = require('./stock');
const stripe = require('./stripe');

const HOW = ['once', 'day', 'week', 'month', 'event', 'eventday'];
const EVENT_SHOWN_DAYS = 14; // a finished event stays on the today switch this long
const MAX_EVENT_DAYS = 31;

/* ---------- HELPERS ---------- */
const money = (cents) => {
  const n = Math.round(Number(cents) || 0);
  const s = (Math.abs(n) / 100).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${n < 0 ? '-' : ''}$${s}`;
};
const ymdOf = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const daysInMonth = (ymd) => {
  const [y, m] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};
const dayLabel = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', timeZone: 'UTC' }).replace('.', '');
const monthName = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-CA', { month: 'long', timeZone: 'UTC' });
const rangeLabel = (a, b) => (a === b ? dayLabel(a) : `${dayLabel(a)} to ${dayLabel(b)}`);
const localParts = (d) => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: config.timezone, hour: 'numeric', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(d))
      .map((x) => [x.type, x.value]),
  );
  return { hour: Number(p.hour), minute: Number(p.minute) };
};
const timeLabel = (d) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: config.timezone, hour: 'numeric', minute: '2-digit', hour12: true })
    .format(new Date(d))
    .replace(/\./g, '');
const hourLabel = (h) => (h === 0 ? '12am' : h < 12 ? `${h}am` : h === 12 ? '12pm' : `${h - 12}pm`);

function cleanDay(v, label) {
  const s = String(v || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || ymdOf(new Date(`${s}T00:00:00Z`)) !== s) throw new HttpError(400, `Choose the ${label}.`);
  return s;
}
function cleanName(v, label, max = 60) {
  const s = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (!s) throw new HttpError(400, `Enter ${label}.`);
  if (s.length > max) throw new HttpError(400, `Keep ${label} to ${max} characters.`);
  return s;
}

/* ---------- EVENTS ---------- */
const eventView = (e) => {
  const first = ymdOf(e.first_day);
  const last = ymdOf(e.last_day);
  return { id: e.id, name: e.name, firstDay: first, lastDay: last, days: daysBetween(first, last), when: rangeLabel(first, last) };
};

async function listEvents() {
  return (await query('SELECT * FROM events ORDER BY first_day, id')).map(eventView);
}

async function eventById(id) {
  const [e] = await query('SELECT * FROM events WHERE id = ?', [Number(id) || 0]);
  return e ? eventView(e) : null;
}

async function saveEvent(id, body, actor) {
  const name = cleanName(body.name, 'a name for the event');
  const first = cleanDay(body.firstDay, 'first day');
  const last = cleanDay(body.lastDay || body.firstDay, 'last day');
  if (last < first) throw new HttpError(400, "The last day can't be before the first day.");
  if (daysBetween(first, last) > MAX_EVENT_DAYS) throw new HttpError(400, `An event can be at most ${MAX_EVENT_DAYS} days.`);
  const [clash] = await query('SELECT name FROM events WHERE first_day <= ? AND last_day >= ? AND id <> ? LIMIT 1', [last, first, id || 0]);
  if (clash) throw new HttpError(409, `Events can't overlap: ${clash.name} is on some of those days.`);
  if (id) {
    const r = await query('UPDATE events SET name = ?, first_day = ?, last_day = ? WHERE id = ?', [name, first, last, id]);
    if (!r.affectedRows) throw new HttpError(404, 'No such event.');
  } else {
    const r = await query('INSERT INTO events (name, first_day, last_day, created_by) VALUES (?, ?, ?, ?)', [name, first, last, actor.id]);
    id = r.insertId;
  }
  await query("INSERT INTO ledger (type, actor_id, note) VALUES ('settings', ?, ?)", [actor.id, `event: ${name} (${rangeLabel(first, last)})`.slice(0, 250)]);
  return { id };
}

// An event's own costs go with it.
async function deleteEvent(id, actor) {
  const e = await eventById(id);
  if (!e) throw new HttpError(404, 'No such event.');
  await query('DELETE FROM costs WHERE event_id = ?', [e.id]);
  await query('DELETE FROM events WHERE id = ?', [e.id]);
  await query("INSERT INTO ledger (type, actor_id, note) VALUES ('settings', ?, ?)", [actor.id, `removed the event ${e.name} and its costs`.slice(0, 250)]);
  return { ok: true };
}

/* ---------- OTHER-COSTS ---------- */
// A cost's share on one day ('YYYY-MM-DD'), in cents (can be fractional).
function shareOn(c, ymd, ev) {
  const amt = c.amount_cents;
  switch (c.how) {
    case 'once':
      return ymdOf(c.on_date) === ymd ? amt : 0;
    case 'day':
      return ymd >= ymdOf(c.starts_on) ? amt : 0;
    case 'week':
      return ymd >= ymdOf(c.starts_on) ? amt / 7 : 0;
    case 'month':
      return ymd >= ymdOf(c.starts_on) ? amt / daysInMonth(ymd) : 0;
    case 'event':
      return ev && ymd >= ev.firstDay && ymd <= ev.lastDay ? amt / ev.days : 0;
    case 'eventday':
      return ev && ymd >= ev.firstDay && ymd <= ev.lastDay ? amt : 0;
    default:
      return 0;
  }
}

// How a cost is counted, in words, for the settings list.
function countedAs(c, ev, today) {
  const from = c.starts_on ? ` from ${dayLabel(ymdOf(c.starts_on))}` : '';
  switch (c.how) {
    case 'once':
      return `on ${dayLabel(ymdOf(c.on_date))}`;
    case 'day':
      return `every day${from}`;
    case 'week':
      return `a share every day (${money(c.amount_cents / 7)} a day)${from}`;
    case 'month':
      return `a share every day (${money(c.amount_cents / daysInMonth(today))} a day in ${monthName(today)})${from}`;
    case 'event':
      return ev ? `for ${ev.name}, spread over its ${ev.days} ${ev.days === 1 ? 'day' : 'days'} (${money(c.amount_cents / ev.days)} a day)` : 'for an event that was removed';
    case 'eventday':
      return ev ? `each day of ${ev.name}` : 'for an event that was removed';
    default:
      return '';
  }
}
const amountAs = (c) => `${money(c.amount_cents)}${{ once: ' once', day: ' a day', week: ' a week', month: ' a month', eventday: ' a day' }[c.how] || ''}`;

async function costRows() {
  return query('SELECT * FROM costs ORDER BY created_at, id');
}

async function listCosts() {
  const [rows, events] = await Promise.all([costRows(), listEvents()]);
  const byId = new Map(events.map((e) => [e.id, e]));
  const today = localYmd();
  return {
    events,
    costs: rows.map((c) => ({
      id: c.id,
      label: c.label,
      amountCents: c.amount_cents,
      how: c.how,
      onDate: c.on_date ? ymdOf(c.on_date) : null,
      startsOn: c.starts_on ? ymdOf(c.starts_on) : null,
      eventId: c.event_id,
      amountText: amountAs(c),
      countedText: countedAs(c, byId.get(c.event_id), today),
    })),
  };
}

async function cleanCost(body) {
  const label = cleanName(body.label, 'what the cost is for');
  const amountCents = Number(body.amountCents);
  if (!Number.isInteger(amountCents) || amountCents < 1 || amountCents > 100000000) throw new HttpError(400, 'Enter the amount in dollars, more than $0.');
  const how = String(body.how || '');
  if (!HOW.includes(how)) throw new HttpError(400, 'Choose how often.');
  const out = { label, amountCents, how, onDate: null, startsOn: null, eventId: null };
  if (how === 'once') out.onDate = cleanDay(body.onDate, 'date');
  else if (how === 'day' || how === 'week' || how === 'month') out.startsOn = body.startsOn ? cleanDay(body.startsOn, 'start date') : localYmd();
  else {
    const e = await eventById(body.eventId);
    if (!e) throw new HttpError(400, 'Choose which event.');
    out.eventId = e.id;
  }
  return out;
}

async function saveCost(id, body, actor) {
  const c = await cleanCost(body || {});
  const vals = [c.label, c.amountCents, c.how, c.onDate, c.startsOn, c.eventId];
  if (id) {
    const r = await query('UPDATE costs SET label = ?, amount_cents = ?, how = ?, on_date = ?, starts_on = ?, event_id = ? WHERE id = ?', [...vals, id]);
    if (!r.affectedRows) throw new HttpError(404, 'No such cost.');
  } else {
    const r = await query('INSERT INTO costs (label, amount_cents, how, on_date, starts_on, event_id, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)', [...vals, actor.id]);
    id = r.insertId;
  }
  await query("INSERT INTO ledger (type, actor_id, note) VALUES ('settings', ?, ?)", [actor.id, `cost: ${c.label}, ${money(c.amountCents)} (${c.how})`.slice(0, 250)]);
  return { id };
}

async function deleteCost(id, actor) {
  const [c] = await query('SELECT label FROM costs WHERE id = ?', [Number(id) || 0]);
  if (!c) throw new HttpError(404, 'No such cost.');
  await query('DELETE FROM costs WHERE id = ?', [id]);
  await query("INSERT INTO ledger (type, actor_id, note) VALUES ('settings', ?, ?)", [actor.id, `removed the cost ${c.label}`.slice(0, 250)]);
  return { ok: true };
}

/* ---------- PERIODS ---------- */
// The today tab's switch: today, events that have started (and ended less
// than 2 weeks ago), and this month.
async function switchList(today = localYmd()) {
  const rows = await query('SELECT * FROM events WHERE first_day <= ? AND last_day >= ? ORDER BY first_day', [today, addDays(today, -EVENT_SHOWN_DAYS)]);
  return [{ key: 'today', label: 'today' }, ...rows.map((e) => ({ key: `event:${e.id}`, label: e.name })), { key: 'month', label: 'this month' }];
}

async function periodOf(view, today) {
  if (!view || view === 'today') {
    const label = new Date(`${today}T12:00:00Z`).toLocaleDateString('en-CA', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).replace(/\./g, '');
    return { kind: 'today', from: today, to: today, title: `today · ${label}` };
  }
  if (view === 'month') return { kind: 'month', from: `${today.slice(0, 8)}01`, to: today, title: `this month · ${monthName(today)}` };
  const m = /^event:(\d+)$/.exec(view);
  const ev = m ? await eventById(m[1]) : null;
  if (!ev) throw new HttpError(404, 'No such event.');
  if (ev.firstDay > today) throw new HttpError(400, `${ev.name} hasn't started yet.`);
  const to = ev.lastDay < today ? ev.lastDay : today;
  return { kind: 'event', from: ev.firstDay, to, event: ev, title: `${ev.name} · ${ev.when}`, dayN: daysBetween(ev.firstDay, to) };
}

/* ---------- SUMMARY ---------- */
// quick: don't wait for Stripe's card fees (the register asks often; it
// uses the fees already read).
async function summary(view, { quick = false } = {}) {
  const today = localYmd();
  const p = await periodOf(view, today);
  const fromUtc = startUtcOf(p.from);
  const toUtc = startUtcOf(addDays(p.to, 1));
  // Fees are read from Stripe in the background; wait a moment for them.
  if (quick) stripe.fillFees().catch(() => {});
  else await Promise.race([stripe.fillFees().catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);

  const [orders, refunds, outRows, costLogs, drinkRows, ledgerRows, [pool], s, costs, events, stockCost, sw] = await Promise.all([
    query(
      `SELECT id, channel, self_qty, gift_qty, price_cents, amount_cents, split_cash_cents, paid_at, fee_cents, stripe_payment_intent, discount_cents
         FROM orders WHERE status IN ('paid', 'refunded') AND paid_at >= ? AND paid_at < ? ORDER BY paid_at`,
      [fromUtc, toUtc],
    ),
    query(`SELECT channel, amount_cents, split_cash_cents, refunded_at FROM orders WHERE status = 'refunded' AND refunded_at >= ? AND refunded_at < ?`, [fromUtc, toUtc]),
    // Stock that went out or was lost, in time order, for when break even came.
    query(
      `SELECT at, cost FROM stock_log
        WHERE at >= ? AND at < ? AND cost IS NOT NULL AND (kind IN (${stock.OUT_KINDS.map(() => '?').join(', ')}) OR (kind = 'count' AND cost < 0))
        ORDER BY at, id`,
      [fromUtc, toUtc, ...stock.OUT_KINDS],
    ),
    // Cost by item.
    query(
      `SELECT drink_id, kind, COALESCE(-SUM(cost), 0) AS cost FROM stock_log
        WHERE at >= ? AND at < ? AND kind IN (${stock.OUT_KINDS.map(() => '?').join(', ')}) GROUP BY drink_id, kind`,
      [fromUtc, toUtc, ...stock.OUT_KINDS],
    ),
    query(
      `SELECT d.id, d.brand, d.flavour, SUM(od.qty) AS qty, SUM(od.qty * od.price_cents) AS sales
         FROM order_drinks od JOIN orders o ON o.id = od.order_id JOIN drinks d ON d.id = od.drink_id
        WHERE o.status IN ('paid', 'refunded') AND o.paid_at >= ? AND o.paid_at < ?
        GROUP BY d.id ORDER BY qty DESC, d.brand, d.flavour`,
      [fromUtc, toUtc],
    ),
    query(`SELECT type, COUNT(*) AS n FROM ledger WHERE at >= ? AND at < ? AND type IN ('redeem', 'putback') GROUP BY type`, [fromUtc, toUtc]),
    query('SELECT patties, cost_each FROM pool WHERE id = 1'),
    getSettings(),
    costRows(),
    listEvents(),
    stock.stockCostBetween(fromUtc, toUtc),
    switchList(today),
  ]);

  // Taken in, and how they paid.
  const byChannel = { cash: 0, booth: 0, tap: 0, online: 0 };
  let takenIn = 0;
  // A split purchase counts its cash part as cash.
  const addPaid = (o, sign) => {
    const cash = o.split_cash_cents || 0;
    takenIn += sign * o.amount_cents;
    byChannel[o.channel] = (byChannel[o.channel] || 0) + sign * (o.amount_cents - cash);
    if (cash) byChannel.cash += sign * cash;
  };
  for (const o of orders) addPaid(o, 1);
  for (const r of refunds) addPaid(r, -1);

  // Card fees. Sales paid through Stripe have a payment id; a sale without
  // its fee yet is counted as waiting.
  const cardOrders = orders.filter((o) => o.stripe_payment_intent);
  const feesCents = cardOrders.reduce((sum, o) => sum + (o.fee_cents || 0), 0);
  const feesWaiting = cardOrders.filter((o) => o.fee_cents === null).length;

  // Other costs: each one's share on each day of the period so far.
  const evById = new Map(events.map((e) => [e.id, e]));
  const days = [];
  for (let d = p.from; d <= p.to; d = addDays(d, 1)) days.push(d);
  const other = [];
  for (const c of costs) {
    const ev = evById.get(c.event_id);
    const cents = days.reduce((sum, d) => sum + shareOn(c, d, ev), 0);
    if (cents > 0.004) other.push({ label: c.label, amountText: amountAs(c), how: c.how, cents: Math.round(cents), eventName: ev ? ev.name : null });
  }
  const otherCents = other.reduce((sum, o) => sum + o.cents, 0);

  const outCents = stockCost.outCents;
  const lostCents = stockCost.lostCents;
  const toCover = outCents + lostCents + otherCents + feesCents;
  const profit = takenIn - outCents;

  // When break even came: walk the sales and the stock that went out in
  // time order, until what came in covers the other costs too.
  const moves = [
    ...orders.map((o) => ({ at: new Date(o.paid_at), cents: o.amount_cents - (o.fee_cents || 0) })),
    ...refunds.map((r) => ({ at: new Date(r.refunded_at), cents: -r.amount_cents })),
    ...outRows.map((r) => ({ at: new Date(r.at), cents: Number(r.cost) })),
  ].sort((a, b) => a.at - b.at);
  let run = 0;
  let reachedAt = null;
  for (const m of moves) {
    run += m.cents;
    if (reachedAt === null && run >= otherCents && run > 0) reachedAt = m.at;
    if (run < otherCents) reachedAt = null;
  }
  const reached = takenIn > 0 && takenIn >= toCover;
  const shortCents = Math.max(0, toCover - takenIn);
  const pattyCost = pool.cost_each === null ? 0 : Number(pool.cost_each);
  const perPatty = s.priceCents - pattyCost;
  const breakEven = {
    reached,
    pastCents: reached ? takenIn - toCover : 0,
    shortCents,
    atLabel: reached && reachedAt ? (p.kind === 'today' ? timeLabel(reachedAt) : dayLabel(localYmd(reachedAt))) : null,
    pattiesToGo: !reached && perPatty > 0 ? Math.ceil(shortCents / perPatty) : null,
    perPattyCents: Math.round(perPatty),
  };

  // Chart: by hour for a day, by day otherwise.
  let chart;
  if (p.kind === 'today') {
    const hours = new Array(24).fill(0);
    for (const o of orders) hours[localParts(o.paid_at).hour] += o.amount_cents;
    const used = hours.map((c, h) => (c ? h : null)).filter((h) => h !== null);
    const first = Math.min(10, ...used);
    const last = Math.max(19, ...used);
    chart = { by: 'hour', bars: hours.slice(first, last + 1).map((cents, i) => ({ label: hourLabel(first + i), cents })) };
  } else {
    const byDay = new Map(days.map((d) => [d, 0]));
    for (const o of orders) {
      const d = localYmd(o.paid_at);
      if (byDay.has(d)) byDay.set(d, byDay.get(d) + o.amount_cents);
    }
    chart = { by: 'day', bars: days.map((d) => ({ label: p.kind === 'month' ? String(Number(d.slice(8))) : dayLabel(d), cents: byDay.get(d) })) };
  }

  // What sold.
  const costFor = (drinkId, kinds) =>
    Math.round(costLogs.filter((r) => (drinkId === null ? r.drink_id === null : r.drink_id === drinkId) && kinds.includes(r.kind)).reduce((sum, r) => sum + Number(r.cost), 0));
  const buyerQty = orders.reduce((sum, o) => sum + o.self_qty, 0);
  const poolQty = orders.reduce((sum, o) => sum + o.gift_qty, 0);
  const sold = {
    buyer: {
      qty: buyerQty,
      salesCents: orders.reduce((sum, o) => sum + o.self_qty * o.price_cents, 0),
      costCents: costFor(null, ['sale', 'pickup']),
    },
    pool: {
      qty: poolQty,
      salesCents: orders.reduce((sum, o) => sum + o.gift_qty * o.price_cents, 0),
      freeCostCents: costFor(null, ['free', 'putback']),
    },
    drinks: drinkRows.map((d) => ({
      name: stock.drinkName(d),
      qty: Number(d.qty),
      salesCents: Number(d.sales),
      costCents: costFor(d.id, ['sale', 'refund']),
    })),
    // What offers took off (free drinks, patty prices).
    offers: {
      count: orders.filter((o) => o.discount_cents > 0).length,
      cents: orders.reduce((sum, o) => sum + (o.discount_cents || 0), 0),
    },
  };
  const led = Object.fromEntries(ledgerRows.map((r) => [r.type, Number(r.n)]));

  return {
    view: p.kind === 'event' ? `event:${p.event.id}` : p.kind,
    kind: p.kind,
    title: p.title,
    from: p.from,
    to: p.to,
    event: p.event || null,
    dayN: p.dayN || null,
    switch: sw,
    takenInCents: takenIn,
    sales: orders.length,
    byChannel,
    stock: { outCents, lostCents, boughtCents: stockCost.boughtCents },
    profitCents: profit,
    marginPct: takenIn > 0 ? Math.round((profit / takenIn) * 100) : null,
    freeGiven: Math.max(0, (led.redeem || 0) - (led.putback || 0)),
    poolWaiting: pool.patties,
    fees: { cents: feesCents, waiting: feesWaiting, problem: stripe.feeProblem(), stripe: Boolean(stripe.paymentMode() && stripe.paymentMode() !== 'demo') },
    other,
    otherCents,
    toCoverCents: toCover,
    breakEven,
    chart,
    sold,
    priceCents: s.priceCents,
  };
}

/* ---------- REGISTER ---------- */
// The break-even box on the register: the event on today, if there is
// one, else today. Dollar amounts only for those who see the money
// numbers; cashiers get the bar and the patties to go.
async function registerBreakEven(withMoney) {
  const today = localYmd();
  const [ev] = await query('SELECT id FROM events WHERE first_day <= ? AND last_day >= ? ORDER BY first_day LIMIT 1', [today, today]);
  const d = await summary(ev ? `event:${ev.id}` : 'today', { quick: true });
  const top = Math.max(d.takenInCents, d.toCoverCents);
  const pctOf = (c) => (top > 0 ? Math.min(100, Math.round((c / top) * 1000) / 10) : 0);
  const out = {
    kind: d.kind,
    label: d.kind === 'event' ? `${d.event.name} · ${d.event.when}` : 'today',
    empty: !d.takenInCents && !d.toCoverCents,
    fillPct: pctOf(d.takenInCents),
    linePct: top > 0 ? pctOf(d.toCoverCents) : 100,
    reached: d.breakEven.reached,
    atLabel: d.breakEven.atLabel,
    pattiesToGo: d.breakEven.pattiesToGo,
    daysLeft: d.kind === 'event' ? Math.max(0, d.event.days - d.dayN) : 0,
  };
  if (withMoney) {
    Object.assign(out, {
      takenInCents: d.takenInCents,
      toCoverCents: d.toCoverCents,
      shortCents: d.breakEven.shortCents,
      pastCents: d.breakEven.pastCents,
    });
  }
  return out;
}

module.exports = { listEvents, saveEvent, deleteEvent, listCosts, saveCost, deleteCost, summary, registerBreakEven, shareOn, HOW };
