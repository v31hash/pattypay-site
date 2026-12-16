/* -----------------------------------------------------------------------
  THANKS-PAGE
  ------------------------------------------------------------------------ */
(function () {
  'use strict';

  const { $, el, api, money, plural, confetti } = PP;
  const id = new URLSearchParams(location.search).get('o');
  let tries = 0;
  let celebrated = false;

  function show(which) {
    for (const s of ['waiting', 'done', 'problem']) $(`#${s}`).classList.toggle('hidden', s !== which);
  }

  /* ---------- RECEIPT ---------- */
  function renderReceipt(o) {
    if (!o.receipt) return;
    $('#rNo').textContent = o.receipt;
    $('#rWhen').textContent = new Date(o.paidAt).toLocaleString('en-CA', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    $('#rLines').replaceChildren(
      ...o.lines.map((l) => el('div', { class: 'receipt-line' }, el('span', { text: l.label }), el('span', { text: money(l.cents, o.currency) }))),
      el('div', { class: 'receipt-line total' }, el('span', { text: 'total' }), el('span', { text: money(o.amountCents, o.currency) })),
    );
    $('#receipt').classList.remove('hidden');
  }

  /* ---------- PAYMENT-CHECK ---------- */
  async function check() {
    tries++;
    let o;
    try {
      o = await api(`/api/order/${encodeURIComponent(id || '')}`);
    } catch {
      show('problem');
      return;
    }
    if (o.status === 'pending') {
      // Stripe usually confirms within seconds; keep checking for 2 minutes.
      if (tries < 60) setTimeout(check, 2000);
      else {
        $('#problemText').textContent = "your payment is still being confirmed. if your card was charged, it will go through: check back on this page in a few minutes.";
        show('problem');
      }
      return;
    }
    if (o.status !== 'paid') {
      $('#problemText').textContent = o.status === 'refunded' ? 'this order was refunded.' : "this payment didn't go through. nothing was charged.";
      show('problem');
      return;
    }

    show('done');
    renderReceipt(o);
    if (o.giftQty) {
      $('#giftLine').textContent = `${plural(o.giftQty, 'patty is', 'patties are')} now waiting, warm, for a stranger.`;
      $('#giftLine').classList.remove('hidden');
    } else {
      $('#doneTitle').textContent = 'thank you!';
    }
    if (o.pickup) {
      $('#pickupBox').classList.remove('hidden');
      $('#pickupCode').textContent = o.pickup.code;
      const things = [o.pickup.qty ? plural(o.pickup.qty, 'patty', 'patties') : '', ...(o.drinks || []).map((d) => `${d.qty} ${d.name}`)].filter(Boolean);
      $('#pickupLine').textContent = o.pickup.status === 'redeemed' ? 'already picked up. enjoy!' : `${things.join(' + ')} for you.`;
      $('#pickupUntil').textContent = new Date(o.pickup.expiresAt).toLocaleDateString('en-CA', { month: 'short', day: 'numeric' });
    }
    if (!celebrated && o.giftQty) {
      celebrated = true;
      confetti();
    }
  }

  if (!id) show('problem');
  else check();
})();
