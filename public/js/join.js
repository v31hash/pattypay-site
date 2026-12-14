(function () {
  const { $, api, toast } = PP;
  const token = new URLSearchParams(location.search).get('t') || '';
  // Keep the token out of the address bar (and browser history) once read.
  history.replaceState(null, '', '/join');

  const show = (id) => {
    for (const s of ['form', 'invalid']) $(`#${s}`).classList.toggle('hidden', s !== id);
  };

  api(`/api/auth/invite?t=${encodeURIComponent(token)}`)
    .then((inv) => {
      if (!inv.valid) return show('invalid');
      $('#jEmail').value = inv.email;
      $('#role').textContent = inv.role;
      $('#invitedBy').textContent = inv.invitedBy || 'the owner';
      show('form');
    })
    .catch(() => show('invalid'));

  // Tell them early if a username is taken.
  let checkTimer;
  $('#jUser').addEventListener('input', () => {
    clearTimeout(checkTimer);
    const u = $('#jUser').value.trim();
    const hint = $('#userHint');
    if (u.length < 3) {
      hint.textContent = '';
      return;
    }
    checkTimer = setTimeout(async () => {
      const r = await api(`/api/auth/username-available?u=${encodeURIComponent(u)}`).catch(() => null);
      if (!r) return;
      hint.className = `small ${r.available ? 'ok' : 'warn'}`;
      hint.textContent = !r.valid ? 'letters, numbers, dots, dashes or underscores only.' : r.available ? '✓ available' : 'already taken. try another.';
    }, 350);
  });

  $('#joinForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if ($('#jPass').value !== $('#jPass2').value) return toast("the two passwords don't match.", 'bad');
    try {
      const r = await api('/api/auth/invite', {
        method: 'POST',
        body: { token, firstName: $('#jFirst').value, lastName: $('#jLast').value, username: $('#jUser').value, password: $('#jPass').value },
      });
      location.assign(r.home);
    } catch (err) {
      if (err.data && err.data.invalidInvite) return show('invalid');
      toast(err.message, 'bad');
    }
  });
})();
