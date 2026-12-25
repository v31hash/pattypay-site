/* -----------------------------------------------------------------------
  HOW-TO-VIDEOS
  ------------------------------------------------------------------------ */
// A walkthrough video for each role, shown at the top of the account tab
// (cashiers: the my account page). Signed-in team only: the files live
// in /videos, outside the public folder, and each person gets the video
// for their own role. Seeking works because sendFile answers range
// requests.
'use strict';

const path = require('node:path');
const express = require('express');
const { query } = require('../db');
const { requireRole } = require('../lib/sessions');
const { PERMS } = require('../services/accounts');

const router = express.Router();
const DIR = path.join(__dirname, '..', '..', 'videos');

// Bump this when the videos are re-made: everyone sees "new" again.
const VIDEO_VERSION = '1.9';

/* ---------- WHICH-VIDEO ---------- */
// Developers see the owner's walkthrough (they test the whole app).
const FILE = { owner: 'owner', developer: 'owner', admin: 'admin', cashier: 'cashier' };

const INFO = {
  owner: {
    title: 'how to use patty pay',
    blurb: 'the walkthrough for owners · 8 min. every screen, shown live, with the checks that stop mistakes.',
    parts: ['what customers see', 'running the booth', 'your dashboard', 'day to day'],
    note: 'your team sees the video for their own role: cashiers get the booth walkthrough, admins get theirs.',
  },
  admin: {
    title: 'how to use patty pay',
    blurb: 'the walkthrough for admins · 8 min. every screen you use, shown live, with the checks that stop mistakes.',
    parts: ['what customers see', 'running the booth', 'your dashboard', 'day to day'],
  },
  cashier: {
    title: 'how to use the register',
    blurb: 'the walkthrough for cashiers · 5 min. codes, cash sales, drinks, receipts and free patties for someone.',
    parts: ['what customers see', 'running the booth', 'day to day'],
  },
};

const signedIn = requireRole(...PERMS.register);
const fileFor = (req) => FILE[req.user.role] || 'cashier';

/* ---------- FILES ---------- */
function send(ext, type) {
  return (req, res) => {
    res.set('Cache-Control', 'private, max-age=86400');
    res.type(type);
    res.sendFile(`${fileFor(req)}.${ext}`, { root: DIR, acceptRanges: true });
  };
}

router.get('/help/video.mp4', signedIn, send('mp4', 'video/mp4'));
router.get('/help/poster.jpg', signedIn, send('jpg', 'image/jpeg'));

/* ---------- INFO-AND-SEEN ---------- */
router.get('/api/help', signedIn, async (req, res) => {
  const [row] = await query('SELECT help_video_seen FROM users WHERE id = ?', [req.user.id]);
  const key = fileFor(req);
  res.set('Cache-Control', 'no-store');
  res.json({
    ...INFO[key],
    src: `/help/video.mp4?v=${VIDEO_VERSION}-${key}`,
    poster: `/help/poster.jpg?v=${VIDEO_VERSION}-${key}`,
    seen: row && row.help_video_seen === VIDEO_VERSION,
  });
});

// Called once they press play: the "new" tag goes away.
router.post('/api/help/seen', signedIn, async (req, res) => {
  await query('UPDATE users SET help_video_seen = ? WHERE id = ?', [VIDEO_VERSION, req.user.id]);
  res.json({ ok: true });
});

module.exports = router;
