/* -----------------------------------------------------------------------
  PAID-PAGE
  ------------------------------------------------------------------------ */
// Where Stripe sends the customer after scan to pay at the booth. Shows
// "show this to the cashier" with the receipt number once Stripe has
// confirmed the payment.
(function () {
  'use strict';

  const { $, el, api, money, plural, confetti } = PP;
  const params = new URLSearchParams(location.search);
  const id = params.get('o');
  let tries = 0;
  let celebrated = false;

  function show(which) {
    for (const s of ['waiting', 'notYet', 'done', 'problem']) $(`#${s}`).classList.toggle('hidden', s !== which);
  }

  /* ---------- RECEIPT ---------- */
  function renderReceipt(o) {
    $('#rNo').textContent = o.receipt;
    $('#rBig').textContent = o.receipt;
    $('#rWhen').textContent = new Date(o.paidAt).toLocaleString('en-CA', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    $('#rLines').replaceChildren(
      ...o.lines.map((l) => el('div', { class: 'receipt-line' }, el('span', { text: l.label }), el('span', { text: money(l.cents, o.currency) }))),
      el('div', { class: 'receipt-line total' }, el('span', { text: 'total' }), el('span', { text: money(o.amountCents, o.currency) })),
    );
    $('#receipt').classList.remove('hidden');
    const things = [o.selfQty ? plural(o.selfQty, 'patty', 'patties') : '', ...(o.drinks || []).map((d) => `${d.qty} ${d.name}`)].filter(Boolean);
    $('#handLine').textContent = things.length ? `they'll hand over your order: ${things.join(' + ')}.` : 'your gift is in. nothing to pick up.';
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
      // Came back from Stripe without paying (Stripe's back arrow).
      if (params.has('back') && tries === 1) {
        $('#backToPay').href = `/q/${encodeURIComponent(id)}`;
        show('notYet');
        return;
      }
      if (params.get('demo') === '1') $('#demoPay').classList.remove('hidden');
      if (tries < 90) setTimeout(check, 2000);
      else {
        $('#problemText').textContent = 'your payment is still being confirmed. if your card was charged, show the cashier this page.';
        show('problem');
      }
      return;
    }
    if (o.status !== 'paid') {
      $('#problemText').textContent = o.status === 'refunded' ? 'this payment was refunded.' : "this QR code was cancelled or ran out before it was paid.";
      show('problem');
      return;
    }

    show('done');
    renderReceipt(o);
    if (o.giftQty) {
      $('#giftLine').textContent = `${plural(o.giftQty, 'patty is', 'patties are')} now waiting, warm, for a stranger.`;
      $('#giftLine').classList.remove('hidden');
      if (!celebrated) {
        celebrated = true;
        confetti();
      }
    } else {
      $('#doneTitle').textContent = "you're all set.";
    }
  }

  /* ---------- DEMO ---------- */
  // Local testing only (no Stripe): the server refuses this otherwise.
  $('#demoPay').addEventListener('click', async () => {
    $('#demoPay').disabled = true;
    await api(`/api/order/${encodeURIComponent(id)}/demo-pay`, { method: 'POST' }).catch(() => {});
  });

  if (!id) show('problem');
  else check();
})();
