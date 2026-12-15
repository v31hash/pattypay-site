// One sign-in page for the whole team. After signing in, everyone goes
// back to the page they asked for, or to their own page: cashiers to the
// register, everyone else to the dashboard.
(function () {
  const { $, api } = PP;

  // Only our own pages, never another site ("//evil.example") or /login itself.
  const raw = new URLSearchParams(location.search).get('next') || '';
  const next = /^\/(?!\/)/.test(raw) && !raw.startsWith('/login') ? raw : '';

  const PAGE_NAMES = { '/admin': 'dashboard', '/register': 'register', '/account': 'account page' };
  const asked = PAGE_NAMES[next.split(/[?#]/)[0]];
  if (asked) {
    $('#backNote').textContent = `sign in to open the ${asked}. you'll be taken back there after.`;
    $('#backNote').classList.remove('hidden');
  }

  const go = (home) => location.replace(next || home);

  // Already signed in: skip this page.
  api('/api/auth/me')
    .then(({ user }) => {
      if (user && user.mustChangePassword) location.replace(`/new-password?next=${encodeURIComponent(next || user.home)}`);
      else if (user) go(user.home);
    })
    .catch(() => {});

  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#loginError').classList.add('hidden');
    try {
      const r = await api('/api/auth/login', { method: 'POST', body: { username: $('#username').value, password: $('#password').value } });
      $('#password').value = '';
      if (r.mustChangePassword) return location.replace(`/new-password?next=${encodeURIComponent(next || r.home)}`);
      go(r.home);
    } catch (err) {
      $('#loginError').textContent = err.message;
      $('#loginError').classList.remove('hidden');
      $('#password').select();
    }
  });
})();
