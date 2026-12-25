/* -----------------------------------------------------------------------
  OFFERS-CALC
  Works out which offer a sale gets. The same file runs on the server
  (which sets every price) and on the register and order pages (which
  show the offer as the sale is put together), so both always agree.
  ------------------------------------------------------------------------ */
(function (root) {
  'use strict';

  /* ---------- EVALUATE ---------- */
  // offers: the live offers for this checkout ({ id, name, kind, patties,
  //   freeQty, priceCents, repeat, drinkIds }).
  // cart: { selfQty, drinks: [{ id, qty }] }. Patties for the pool never count.
  // menu: { pattyCents, drinks: [{ id, priceCents }] }.
  // Returns the one offer that saves the most (or none), what it saves,
  // which drinks are free, and a hint when a free drink is there to pick.
  function evaluate(offers, cart, menu) {
    const price = new Map((menu.drinks || []).map((d) => [d.id, d.priceCents]));
    const self = Math.max(0, Number(cart.selfQty) || 0);
    let best = null;
    const options = [];
    for (const o of offers || []) {
      if (!o.patties || self < o.patties) continue;
      const times = o.repeat ? Math.floor(self / o.patties) : 1;
      if (o.kind === 'price') {
        const saving = times * (o.patties * menu.pattyCents - o.priceCents);
        if (saving > 0) options.push({ offer: o, times, saving, free: {} });
      } else if (o.kind === 'drinks') {
        const allowed = new Set(o.drinkIds || []);
        const units = times * (o.freeQty || 1);
        // The dearest drinks in the sale go free first.
        const inCart = [];
        for (const d of cart.drinks || []) {
          if (!allowed.has(d.id) || !price.has(d.id)) continue;
          for (let i = 0; i < d.qty; i++) inCart.push({ id: d.id, cents: price.get(d.id) });
        }
        inCart.sort((a, b) => b.cents - a.cents || a.id - b.id);
        const free = {};
        let saving = 0;
        for (const u of inCart.slice(0, units)) {
          free[u.id] = (free[u.id] || 0) + 1;
          saving += u.cents;
        }
        const top = Math.max(0, ...[...allowed].filter((id) => price.has(id)).map((id) => price.get(id)));
        options.push({ offer: o, times, saving, free, units, used: Math.min(units, inCart.length), potential: units * top });
      }
    }
    for (const x of options) {
      if (x.saving > 0 && (!best || x.saving > best.saving || (x.saving === best.saving && x.offer.id < best.offer.id))) best = x;
    }
    // A free drink still to pick, when it would save more than what applies now.
    let hint = null;
    for (const x of options) {
      if (x.offer.kind !== 'drinks') continue;
      const left = x.units - (best === x ? x.used : 0);
      if (left <= 0) continue;
      const could = x.potential;
      if (best && best !== x && could <= best.saving) continue;
      if (!hint || could > hint.potentialCents) {
        hint = { offerId: x.offer.id, name: x.offer.name, left, drinkIds: x.offer.drinkIds || [], potentialCents: could, takesOver: Boolean(best && best !== x) };
      }
    }
    return {
      offer: best ? { id: best.offer.id, name: best.offer.name, kind: best.offer.kind, times: best.times, patties: best.offer.patties, priceCents: best.offer.priceCents || null } : null,
      savingCents: best ? best.saving : 0,
      free: best ? best.free : {},
      hint,
    };
  }

  /* ---------- DESCRIBE ---------- */
  // An offer in a few words, for the "today's offers" lists. money(cents)
  // is the page's own formatter. forYou: the order page says "for you".
  function describe(o, money, forYou) {
    const who = forYou ? ' for you' : '';
    if (o.kind === 'price') {
      return `${o.patties} patties${who} for ${money(o.priceCents)}${o.repeat ? `, for every ${o.patties}` : ''}`;
    }
    const drinks = o.freeQty === 1 ? 'a free drink' : `${o.freeQty} free drinks`;
    return `buy ${o.patties}${who}, get ${drinks}${o.repeat ? `, for every ${o.patties}` : ''}`;
  }

  const api = { evaluate, describe };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PPOffers = api;
})(this);
