/* -----------------------------------------------------------------------
  FREE-PATTY-PAGE
  ------------------------------------------------------------------------ */
(function () {
  'use strict';

  const { $, api, toast, poll } = PP;
  const EMAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  const SAVED_EMAIL = 'pp-free-email';

  let voucher = null;
  let state = null;
  let dismissed = null; // code of a voucher the person closed with "done"

  /* ---------- EMAIL ---------- */
  // Kept on this phone only, so they don't type it again next time.
  try {
    $('#fEmail').value = localStorage.getItem(SAVED_EMAIL) || '';
  } catch {
    /* storage blocked: they type it */
  }

  const emailLooksRight = () => EMAIL_OK.test($('#fEmail').value.trim());

  // Short titles for the reasons the server can refuse.
  function problemTitle(err) {
    const d = err.data || {};
    if (d.emailUsed) return 'already used today.';
    if (d.phoneUsed) return 'already claimed on this phone today.';
    if (d.staff) return "team members can't claim a free patty.";
    return 'not this time.';
  }

  function showProblem(err) {
    $('#claimProblemTitle').textContent = problemTitle(err);
    $('#claimProblemText').textContent = err.message;
    $('#claimProblem').classList.remove('hidden');
  }

  function hideProblem() {
    $('#claimProblem').classList.add('hidden');
  }

  /* ---------- STATE ---------- */
  function canClaim(s) {
    return s.boothOpen && s.available > 0 && !s.pattySoldOut && emailLooksRight();
  }

  function renderState(s) {
    state = s;
    for (const node of document.querySelectorAll('[data-bind]')) {
      if (node.dataset.bind in s) node.textContent = s[node.dataset.bind];
    }
    const showVoucher = voucher && ['pending', 'redeemed'].includes(voucher.status);
    $('#choose').classList.toggle('hidden', Boolean(showVoucher));
    $('#voucher').classList.toggle('hidden', !showVoucher);
    $('#closed').classList.toggle('hidden', s.boothOpen);
    const soldOut = Boolean(s.pattySoldOut);
    // Only whether patties are waiting is shown, never how many.
    const waiting = s.boothOpen && s.available > 0 && !soldOut;
    $('#waitingLine').classList.toggle('hidden', !waiting);
    $('#empty').classList.toggle('hidden', !s.boothOpen || waiting);
    $('#emptyTitle').textContent = soldOut ? 'the booth has sold out of patties for now.' : "every patty's been claimed for now.";
    $('#claim').disabled = !canClaim(s);
  }

  /* ---------- VOUCHER ---------- */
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
    const left = Math.max(0, new Date(voucher.expiresAt).getTime() - Date.now());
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

  /* ---------- CLAIM ---------- */
  $('#fEmail').addEventListener('input', () => {
    hideProblem();
    if (state) $('#claim').disabled = !canClaim(state);
  });

  $('#claimForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!emailLooksRight()) return;
    const email = $('#fEmail').value.trim();
    $('#claim').disabled = true;
    hideProblem();
    try {
      const r = await api('/api/claim', { method: 'POST', body: { email } });
      try {
        localStorage.setItem(SAVED_EMAIL, email);
      } catch {
        /* fine */
      }
      voucher = r.voucher;
      renderState(state);
      renderVoucher();
      window.scrollTo(0, 0);
    } catch (err) {
      if (err.status === 403 || err.status === 429) showProblem(err);
      else toast(err.message, 'bad');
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
