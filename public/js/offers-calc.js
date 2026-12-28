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
  //   freeQty, priceCents, repeat, drinkIds }; a case deal has kind 'case'
  //   and cases: [{ id, size, priceCents }], one per drink).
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
      if (o.kind === 'case') {
        // Whole cases of one flavour: each drink's own size and case price.
        const qty = new Map((cart.drinks || []).map((d) => [d.id, Number(d.qty) || 0]));
        const got = [];
        for (const c of o.cases || []) {
          const each = price.get(c.id);
          const n = Math.floor((qty.get(c.id) || 0) / c.size);
          const per = each === undefined ? 0 : c.size * each - c.priceCents;
          if (n > 0 && per > 0) got.push({ id: c.id, n, per });
        }
        // Once per sale: the one case that saves the most.
        const use = o.repeat ? got : got.sort((a, b) => b.per - a.per || a.id - b.id).slice(0, 1).map((g) => ({ ...g, n: 1 }));
        const cases = {};
        let saving = 0;
        let times = 0;
        for (const g of use) {
          cases[g.id] = g.n;
          saving += g.n * g.per;
          times += g.n;
        }
        if (saving > 0) options.push({ offer: o, times, saving, free: {}, cases });
        continue;
      }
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
    // A free drink still to pick, when it would save more than what applies
    // now. pickable: the drinks of every such offer, for the "free" tags.
    let hint = null;
    const pickable = new Set();
    for (const x of options) {
      if (x.offer.kind !== 'drinks') continue;
      const left = x.units - (best === x ? x.used : 0);
      if (left <= 0) continue;
      const could = x.potential;
      if (best && best !== x && could <= best.saving) continue;
      for (const id of x.offer.drinkIds || []) pickable.add(id);
      if (!hint || could > hint.potentialCents) {
        hint = { offerId: x.offer.id, name: x.offer.name, left, drinkIds: x.offer.drinkIds || [], potentialCents: could, takesOver: Boolean(best && best !== x) };
      }
    }
    return {
      offer: best ? { id: best.offer.id, name: best.offer.name, kind: best.offer.kind, times: best.times, patties: best.offer.patties, priceCents: best.offer.priceCents || null } : null,
      savingCents: best ? best.saving : 0,
      free: best ? best.free : {},
      cases: best && best.cases ? best.cases : {},
      hint,
      pickable: [...pickable],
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
    if (o.kind === 'case') {
      const low = Math.min(...(o.cases || []).map((c) => c.priceCents));
      return `buy a whole case of one flavour${who} and save${Number.isFinite(low) ? `, from ${money(low)} a case` : ''}`;
    }
    const drinks = o.freeQty === 1 ? 'a free drink' : `${o.freeQty} free drinks`;
    return `buy ${o.patties}${who}, get ${drinks}${o.repeat ? `, for every ${o.patties}` : ''}`;
  }

  const api = { evaluate, describe };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PPOffers = api;
})(this);
