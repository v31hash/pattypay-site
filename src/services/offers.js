/* -----------------------------------------------------------------------
  OFFERS
  ------------------------------------------------------------------------ */
// Deals set up in settings: free drinks (the customer picks from the
// drinks ticked for the offer), a patty price (2 for $8.50), or a case
// price (a whole case of one flavour, each drink with its own case). An offer
// applies by itself when a sale qualifies; one offer per sale, the one that
// saves the most (see public/js/offers-calc.js, shared with the pages).
// Only patties the customer takes count, never patties for the pool. A free
// drink is optional: the sale goes through without one.
const { query, tx } = require('../db');
const { HttpError, localYmd } = require('../lib/util');
const calc = require('../../public/js/offers-calc');

const KINDS = ['drinks', 'price', 'case'];
const WHEN = ['always', 'dates', 'event'];

/* ---------- HELPERS ---------- */
const ymdOf = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null);
const dayLabel = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', timeZone: 'UTC' }).replace('.', '');
const money = (cents) => `$${(cents / 100).toFixed(2)}`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function whole(v, label, min, max) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${label} must be a whole number from ${min} to ${max}.`);
  return n;
}
function cleanDay(v, label) {
  const s = String(v || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new HttpError(400, `Choose the ${label}.`);
  return s;
}

/* ---------- READ ---------- */
async function rows() {
  const [offers, links, events] = await Promise.all([
    query('SELECT * FROM offers ORDER BY active DESC, id'),
    query(
      `SELECT od.offer_id, od.drink_id, od.case_price_cents, d.brand, d.flavour, d.price_cents, d.on_sale, d.stock, d.case_size
         FROM offer_drinks od JOIN drinks d ON d.id = od.drink_id ORDER BY d.brand, d.flavour`,
    ),
    query('SELECT id, name, first_day, last_day FROM events'),
  ]);
  const evById = new Map(events.map((e) => [e.id, { id: e.id, name: e.name, firstDay: ymdOf(e.first_day), lastDay: ymdOf(e.last_day) }]));
  return offers.map((o) => ({ ...o, drinks: links.filter((l) => l.offer_id === o.id), event: evById.get(o.event_id) || null }));
}

// Is it on today (the booth's day)?
function onToday(o, today) {
  if (!o.active) return false;
  if (o.when_kind === 'dates') return today >= ymdOf(o.from_day) && today <= ymdOf(o.to_day);
  if (o.when_kind === 'event') return Boolean(o.event) && today >= o.event.firstDay && today <= o.event.lastDay;
  return true;
}

const drinkName = (d) => `${d.brand} ${d.flavour}`;

function describe(o, today) {
  const caseText = () =>
    o.drinks.length
      ? `${o.drinks.map((d) => `${drinkName(d)}: ${d.case_size || '?'} for ${d.case_price_cents ? money(d.case_price_cents) : '?'}`).join(', ')}${o.repeat_each ? ' · for every case' : ' · one case per sale'}`
      : 'no drinks ticked yet';
  const getText =
    o.kind === 'price'
      ? `${plural(o.patties, 'patty', 'patties')} for ${money(o.price_cents)}${o.repeat_each ? ` · for every ${o.patties}` : ''}`
      : o.kind === 'case'
        ? caseText()
        : `${plural(o.free_qty, 'free drink', 'free drinks')}${o.repeat_each ? ` for every ${o.patties} patties` : ''}: ${o.drinks.length ? o.drinks.map(drinkName).join(', ') : 'no drinks ticked yet'}`;
  let when = 'always';
  if (o.when_kind === 'dates') when = `${dayLabel(ymdOf(o.from_day))} to ${dayLabel(ymdOf(o.to_day))}`;
  if (o.when_kind === 'event') when = o.event ? `during ${o.event.name}` : 'during an event that was removed';
  const where = o.at_register && o.online ? 'register and online' : o.at_register ? 'register only' : 'online only';
  const ended = (o.when_kind === 'dates' && today > ymdOf(o.to_day)) || (o.when_kind === 'event' && o.event && today > o.event.lastDay);
  return {
    id: o.id,
    name: o.name,
    kind: o.kind,
    patties: o.patties,
    freeQty: o.free_qty,
    priceCents: o.price_cents,
    repeat: Boolean(o.repeat_each),
    when: o.when_kind,
    fromDay: ymdOf(o.from_day),
    toDay: ymdOf(o.to_day),
    eventId: o.event_id,
    atRegister: Boolean(o.at_register),
    online: Boolean(o.online),
    active: Boolean(o.active),
    showNew: Boolean(o.show_new),
    drinkIds: o.drinks.map((d) => d.drink_id),
    cases: o.kind === 'case' ? o.drinks.map((d) => ({ drinkId: d.drink_id, size: d.case_size, priceCents: d.case_price_cents })) : [],
    buyText: o.kind === 'case' ? 'a whole case of one flavour' : `${plural(o.patties, 'patty', 'patties')} for themselves`,
    getText,
    whenText: `${when}${ended ? ' · ended' : ''} · ${where}`,
    onNow: onToday(o, today),
  };
}

// Settings list.
async function list() {
  const today = localYmd();
  return (await rows()).map((o) => describe(o, today));
}

// The offers on right now for a checkout: 'register' or 'online'. Free
// drinks only count drinks that are on sale.
async function live(where) {
  const today = localYmd();
  return (await rows())
    .filter((o) => onToday(o, today) && (where === 'online' ? o.online : o.at_register))
    .map((o) => ({
      id: o.id,
      name: o.name,
      kind: o.kind,
      patties: o.patties,
      freeQty: o.free_qty,
      priceCents: o.price_cents,
      repeat: Boolean(o.repeat_each),
      showNew: Boolean(o.show_new),
      drinkIds: o.drinks.filter((d) => d.on_sale).map((d) => d.drink_id),
      cases:
        o.kind === 'case'
          ? o.drinks.filter((d) => d.on_sale && d.case_size > 1 && d.case_price_cents > 0).map((d) => ({ id: d.drink_id, size: d.case_size, priceCents: d.case_price_cents }))
          : undefined,
    }))
    .filter((o) => o.kind === 'price' || (o.kind === 'case' ? o.cases.length : o.drinkIds.length));
}

// The offer a sale gets, from the server's own prices.
async function forSale({ channel, selfQty, drinks, pattyCents }) {
  const where = channel === 'online' ? 'online' : 'register';
  const offers = await live(where);
  if (!offers.length) return { offer: null, savingCents: 0, free: {} };
  return calc.evaluate(offers, { selfQty, drinks: drinks.map((d) => ({ id: d.id, qty: d.qty })) }, { pattyCents, drinks: drinks.map((d) => ({ id: d.id, priceCents: d.priceCents })) });
}

// One drink's case in a case deal (its size and the offer's case price).
async function caseOf(offerId, drinkId) {
  const [r] = await query(
    `SELECT d.case_size AS size, od.case_price_cents AS priceCents FROM offer_drinks od JOIN drinks d ON d.id = od.drink_id
      WHERE od.offer_id = ? AND od.drink_id = ?`,
    [offerId, drinkId],
  );
  return r && r.size && r.priceCents ? r : null;
}

/* ---------- SAVE ---------- */
async function clean(body) {
  const name = String(body.name ?? '').trim().replace(/\s+/g, ' ');
  if (!name) throw new HttpError(400, 'Give the offer a name: customers see it.');
  if (name.length > 60) throw new HttpError(400, 'Keep the name to 60 characters.');
  const kind = String(body.kind || '');
  if (!KINDS.includes(kind)) throw new HttpError(400, 'Choose free drinks, a patty price or a case price.');
  const patties = kind === 'case' ? 0 : whole(body.patties, 'Patties they buy', 1, 50);
  const out = {
    name,
    kind,
    patties,
    freeQty: null,
    priceCents: null,
    repeat: body.repeat ? 1 : 0,
    when: WHEN.includes(body.when) ? body.when : 'always',
    fromDay: null,
    toDay: null,
    eventId: null,
    atRegister: body.atRegister === false ? 0 : 1,
    online: body.online === false ? 0 : 1,
    active: body.active === false ? 0 : 1,
    showNew: body.showNew === true ? 1 : 0,
    drinkIds: [],
    cases: [],
  };
  if (!out.atRegister && !out.online) throw new HttpError(400, 'Tick the register, the online order page, or both.');
  if (kind === 'drinks') {
    out.freeQty = whole(body.freeQty ?? 1, 'Free drinks', 1, 10);
    const ids = [...new Set((Array.isArray(body.drinkIds) ? body.drinkIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (!ids.length) throw new HttpError(400, 'Tick at least one drink they can choose from.');
    const found = await query(`SELECT id FROM drinks WHERE id IN (${ids.map(() => '?').join(', ')})`, ids);
    if (found.length !== ids.length) throw new HttpError(400, "One of those drinks isn't on the menu any more.");
    out.drinkIds = ids;
  } else if (kind === 'case') {
    // Each ticked drink: its case size and the price of a whole case.
    const list = Array.isArray(body.cases) ? body.cases : [];
    const seen = new Set();
    for (const c of list) {
      const id = Number(c && c.drinkId);
      if (!Number.isInteger(id) || id < 1 || seen.has(id)) continue;
      seen.add(id);
      const [d] = await query('SELECT id, brand, flavour, price_cents FROM drinks WHERE id = ?', [id]);
      if (!d) throw new HttpError(400, "One of those drinks isn't on the menu any more.");
      const size = whole(c.size, `The case size for ${drinkName(d)}`, 2, 500);
      const priceCents = whole(c.priceCents, `The case price for ${drinkName(d)} (in cents)`, 1, 1000000);
      if (priceCents >= size * d.price_cents) throw new HttpError(400, `That's not a deal: ${size} ${drinkName(d)} are ${money(size * d.price_cents)} already.`);
      out.cases.push({ drinkId: id, size, priceCents });
    }
    if (!out.cases.length) throw new HttpError(400, 'Tick at least one drink, with its case size and case price.');
    out.drinkIds = out.cases.map((c) => c.drinkId);
  } else {
    out.priceCents = whole(body.priceCents, 'The price (in cents)', 1, 100000);
    const { getSettings } = require('../lib/settings');
    const s = await getSettings();
    if (out.priceCents >= patties * s.priceCents) throw new HttpError(400, `That's not a deal: ${patties} patties are ${money(patties * s.priceCents)} already.`);
  }
  if (out.when === 'dates') {
    out.fromDay = cleanDay(body.fromDay, 'first day');
    out.toDay = cleanDay(body.toDay || body.fromDay, 'last day');
    if (out.toDay < out.fromDay) throw new HttpError(400, "The last day can't be before the first day.");
  }
  if (out.when === 'event') {
    const [e] = await query('SELECT id FROM events WHERE id = ?', [Number(body.eventId) || 0]);
    if (!e) throw new HttpError(400, 'Choose which event.');
    out.eventId = e.id;
  }
  return out;
}

async function save(id, body, actor) {
  const o = await clean(body || {});
  const vals = [o.name, o.kind, o.patties, o.freeQty, o.priceCents, o.repeat, o.when, o.fromDay, o.toDay, o.eventId, o.atRegister, o.online, o.active, o.showNew];
  await tx(async (q) => {
    if (id) {
      const r = await q(
        `UPDATE offers SET name = ?, kind = ?, patties = ?, free_qty = ?, price_cents = ?, repeat_each = ?, when_kind = ?,
                from_day = ?, to_day = ?, event_id = ?, at_register = ?, online = ?, active = ?, show_new = ? WHERE id = ?`,
        [...vals, id],
      );
      if (!r.affectedRows) throw new HttpError(404, 'No such offer.');
      await q('DELETE FROM offer_drinks WHERE offer_id = ?', [id]);
    } else {
      const r = await q(
        `INSERT INTO offers (name, kind, patties, free_qty, price_cents, repeat_each, when_kind, from_day, to_day, event_id, at_register, online, active, show_new, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [...vals, actor.id],
      );
      id = r.insertId;
    }
    if (o.kind === 'case') {
      // The case size lives on the drink, so the next offer starts with it.
      for (const c of o.cases) {
        await q('INSERT INTO offer_drinks (offer_id, drink_id, case_price_cents) VALUES (?, ?, ?)', [id, c.drinkId, c.priceCents]);
        await q('UPDATE drinks SET case_size = ? WHERE id = ?', [c.size, c.drinkId]);
      }
    } else {
      for (const d of o.drinkIds) await q('INSERT INTO offer_drinks (offer_id, drink_id) VALUES (?, ?)', [id, d]);
    }
    await q("INSERT INTO ledger (type, actor_id, note) VALUES ('settings', ?, ?)", [actor.id, `offer: ${o.name}${o.active ? '' : ' (off)'}`.slice(0, 250)]);
  });
  return { id };
}

// The switch in the list.
async function setActive(id, active, actor) {
  const [o] = await query('SELECT name FROM offers WHERE id = ?', [id]);
  if (!o) throw new HttpError(404, 'No such offer.');
  await query('UPDATE offers SET active = ? WHERE id = ?', [active ? 1 : 0, id]);
  await query("INSERT INTO ledger (type, actor_id, note) VALUES ('settings', ?, ?)", [actor.id, `offer ${o.name} turned ${active ? 'on' : 'off'}`.slice(0, 250)]);
  return { ok: true };
}

async function remove(id, actor) {
  const [o] = await query('SELECT name FROM offers WHERE id = ?', [id]);
  if (!o) throw new HttpError(404, 'No such offer.');
  await query('DELETE FROM offer_drinks WHERE offer_id = ?', [id]);
  await query('DELETE FROM offers WHERE id = ?', [id]);
  await query("INSERT INTO ledger (type, actor_id, note) VALUES ('settings', ?, ?)", [actor.id, `removed the offer ${o.name}`.slice(0, 250)]);
  return { ok: true };
}

module.exports = { list, live, forSale, caseOf, save, setActive, remove };
