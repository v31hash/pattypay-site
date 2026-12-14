(function () {
  const { $, api, toast } = PP;
  const show = (id) => {
    for (const s of ['form', 'done', 'noToken']) $(`#${s}`).classList.toggle('hidden', s !== id);
  };

  api('/api/auth/setup').then((r) => {
    if (!r.needed) show('done');
    else if (!r.tokenConfigured) show('noToken');
    else show('form');
  });

  $('#setupForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/auth/setup', {
        method: 'POST',
        body: {
          token: $('#token').value,
          firstName: $('#first').value,
          lastName: $('#last').value,
          email: $('#email').value,
          username: $('#username').value,
          password: $('#password').value,
        },
      });
      show('done');
    } catch (err) {
      toast(err.message, 'bad');
    }
  });
})();
