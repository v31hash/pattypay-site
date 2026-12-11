(function () {
  const { $, api, toast, poll } = PP;
  let voucher = null;
  let state = null;
  let dismissed = null; // code of a voucher the person closed with "done"

  function renderState(s) {
    state = s;
    for (const node of document.querySelectorAll('[data-bind]')) {
      if (node.dataset.bind in s) node.textContent = s[node.dataset.bind];
    }
    const showVoucher = voucher && ['pending', 'redeemed'].includes(voucher.status);
    $('#choose').classList.toggle('hidden', Boolean(showVoucher));
    $('#voucher').classList.toggle('hidden', !showVoucher);
    $('#closed').classList.toggle('hidden', s.boothOpen);
    $('#empty').classList.toggle('hidden', !s.boothOpen || s.available > 0);
    $('#claim').disabled = !s.boothOpen || s.available < 1;
  }

  function renderVoucher() {
    if (!voucher) return;
    $('#vCode').textContent = voucher.code;
    const redeemed = voucher.status === 'redeemed';
    const expired = voucher.status === 'expired' || new Date(voucher.expiresAt).getTime() <= Date.now();
    $('#vStatus').textContent = redeemed ? 'enjoy!' : expired ? 'expired' : 'ready';
    $('#vStatus').className = `tag ${redeemed ? 'leaf' : expired ? 'chilli' : ''}`;
    $('#vTitle').textContent = redeemed ? 'enjoy your patty.' : expired ? 'this code expired. tap below for a new one.' : 'show this to the cashier.';
    $('#vCancel').classList.toggle('hidden', redeemed || expired);
    $('#vDone').classList.toggle('hidden', !(redeemed || expired));
  }

  setInterval(() => {
    $('#vClock').textContent = new Date().toLocaleTimeString('en-CA', { hour12: false });
    if (!voucher || voucher.status !== 'pending') return;
    const left = Math.max(0, new Date(voucher.expiresAt).getTime() - (Date.now()));
    const m = Math.floor(left / 60000);
    const s = Math.floor((left % 60000) / 1000);
    $('#vLeft').textContent = `${m}:${String(s).padStart(2, '0')}`;
    if (!left) renderVoucher();
  }, 1000);

  async function refresh() {
    const [s, v] = await Promise.all([api('/api/state'), api('/api/voucher')]);
    voucher = v.voucher;
    if (voucher && (voucher.status === 'expired' || voucher.code === dismissed)) voucher = null;
    renderState(s);
    renderVoucher();
  }

  $('#claim').addEventListener('click', async () => {
    $('#claim').disabled = true;
    try {
      const r = await api('/api/claim', { method: 'POST' });
      voucher = r.voucher;
      renderState(state);
      renderVoucher();
      window.scrollTo(0, 0);
    } catch (err) {
      toast(err.message, 'bad');
      refresh().catch(() => {});
    }
  });

  $('#vCancel').addEventListener('click', async () => {
    await api('/api/voucher/cancel', { method: 'POST' }).catch(() => {});
    voucher = null;
    refresh().catch(() => {});
  });
  $('#vDone').addEventListener('click', () => {
    dismissed = voucher && voucher.code;
    voucher = null;
    refresh().catch(() => {});
  });

  poll(refresh, 5000);
})();
