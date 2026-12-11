(function () {
  const { $, api, money, toast, poll, stepper } = PP;
  let state = null;

  const self = stepper($('#selfStep'), { min: 0, max: 10, value: 0, onChange: update });
  const gift = stepper($('#giftStep'), { min: 0, max: 20, value: 1, onChange: update });

  function update() {
    if (!state) return;
    const n = self.value + gift.value;
    const parts = [];
    if (self.value) parts.push(`${self.value} for you`);
    if (gift.value) parts.push(`${gift.value} for the pool`);
    $('#summary').textContent = parts.length ? parts.join(' + ') : 'choose at least one';
    $('#total').textContent = money(n * state.priceCents, state.currency);
    $('#pay').disabled = n < 1 || !state.onlinePayments;
  }

  function render(s) {
    state = s;
    for (const node of document.querySelectorAll('[data-bind]')) {
      const k = node.dataset.bind;
      if (k in s) node.textContent = s[k];
    }
    self.setMax(s.maxSelfQty);
    gift.setMax(s.maxGiftQty);
    const online = Boolean(s.onlinePayments);
    $('#orderBox').classList.toggle('hidden', !online);
    $('#cashOnly').classList.toggle('hidden', online);
    const demo = s.onlinePayments === 'demo';
    $('#payNote').textContent = demo
      ? 'demo mode: no real payment is taken.'
      : "apple pay, google pay and cards on stripe's secure page. we never see your card.";
    update();
  }

  $('#pay').addEventListener('click', async () => {
    const btn = $('#pay');
    btn.disabled = true;
    try {
      const r = await api('/api/order', { method: 'POST', body: { selfQty: self.value, giftQty: gift.value } });
      if (r.url) return location.assign(r.url); // Stripe Checkout
      if (r.demo) {
        await api(`/api/order/${r.orderId}/demo-pay`, { method: 'POST' });
        location.assign(`/thanks?o=${r.orderId}`);
      }
    } catch (err) {
      toast(err.message, 'bad');
      btn.disabled = false;
    }
  });

  if (new URLSearchParams(location.search).get('order') === 'cancelled') {
    toast('no worries, nothing was charged.');
    history.replaceState(null, '', '/');
  }

  poll(async () => render(await api('/api/state')), 8000);
})();
