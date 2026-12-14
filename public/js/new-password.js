(function () {
  const { $, api, toast } = PP;
  // Only go back to pages on this site.
  const nextParam = new URLSearchParams(location.search).get('next') || '';
  const next = /^\/[a-z-]*$/.test(nextParam) ? nextParam : null;

  api('/api/auth/me').then(({ user }) => {
    if (!user) location.assign('/register');
    else if (!user.mustChangePassword) location.assign(next || user.home);
  });

  $('#pwForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if ($('#next').value !== $('#next2').value) return toast("the two new passwords don't match.", 'bad');
    try {
      const r = await api('/api/auth/password', { method: 'POST', body: { current: $('#cur').value, next: $('#next').value } });
      location.assign(next || r.home);
    } catch (err) {
      toast(err.message, 'bad');
    }
  });

  $('#logout').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    location.assign('/register');
  });
})();
