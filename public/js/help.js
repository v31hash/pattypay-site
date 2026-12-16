/* -----------------------------------------------------------------------
  HOW-TO-VIDEO
  ------------------------------------------------------------------------ */
// The walkthrough video for the signed-in person's role, at the top of
// the account tab (and the cashier's my account page).
(function () {
  'use strict';

  const { el, api } = PP;
  let loaded = false;

  /* ---------- CARD ---------- */
  function card(box, info) {
    const tag = info.seen ? null : el('span', { class: 'help-new', text: 'new' });
    const video = el('video', {
      class: 'help-video-player',
      src: info.src,
      poster: info.poster,
      controls: true,
      preload: 'none',
      playsinline: true,
    });

    // Pressing play counts as watched: the "new" tag goes away.
    video.addEventListener('play', () => {
      if (!tag || !tag.isConnected) return;
      tag.remove();
      api('/api/help/seen', { method: 'POST' }).catch(() => {});
    });

    box.replaceChildren(
      video,
      el(
        'div',
        { class: 'help-video-text stack' },
        el('h2', {}, info.title, tag),
        el('p', { text: info.blurb }),
        el('div', { class: 'help-video-parts' }, ...info.parts.map((p) => el('span', { text: p }))),
        info.note ? el('p', { class: 'small muted', text: info.note }) : null,
      ),
    );
    box.classList.remove('hidden');
  }

  /* ---------- LOAD ---------- */
  PP.helpVideo = async (box) => {
    if (!box || loaded) return;
    loaded = true;
    try {
      card(box, await api('/api/help'));
    } catch {
      loaded = false; // try again next time the tab opens
    }
  };
})();
