(function () {
  const { $, api, toast } = PP;
  const token = new URLSearchParams(location.search).get('t') || '';
  if (token) history.replaceState(null, '', '/reset');

  const show = (id) => {
    for (const s of ['ask', 'sent', 'choose', 'invalid']) $(`#${s}`).classList.toggle('hidden', s !== id);
  };

  // /forgot (or /reset with no link): ask for the email.
  if (!token) show('ask');
  else {
    api(`/api/auth/reset?t=${encodeURIComponent(token)}`)
      .then((r) => {
        if (!r.valid) return show('invalid');
        $('#rUser').textContent = r.username;
        show('choose');
      })
      .catch(() => show('invalid'));
  }

  $('#askForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/auth/forgot', { method: 'POST', body: { email: $('#aEmail').value } });
      show('sent');
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  $('#chooseForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if ($('#rPass').value !== $('#rPass2').value) return toast("the two passwords don't match.", 'bad');
    try {
      const r = await api('/api/auth/reset', { method: 'POST', body: { token, password: $('#rPass').value } });
      toast('password saved.', 'good');
      setTimeout(() => location.assign(r.home), 800);
    } catch (err) {
      if (err.data && err.data.invalidReset) return show('invalid');
      toast(err.message, 'bad');
    }
  });
})();
