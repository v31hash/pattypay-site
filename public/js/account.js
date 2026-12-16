// My account: name, email and password. Every role can use this page;
// it's how cashiers, who don't have the dashboard, reach their account.
(function () {
  const { $ } = PP;
  PP.signedIn().then((user) => {
    const showWho = (u) => ($('#who').textContent = `${u.name} · ${u.role}`);
    showWho(user);
    PP.menu(user, 'account');
    PP.accountForms(user, showWho);
    $('#account').classList.remove('hidden');
    PP.helpVideo($('#helpVideo'));
  });
})();
