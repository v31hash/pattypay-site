/* -----------------------------------------------------------------------
  EMAIL
  ------------------------------------------------------------------------ */
// Sends invites, password resets, receipts and free patty codes through the
// cPanel mailbox set in SMTP_HOST / SMTP_USER / SMTP_PASSWORD. If email
// isn't set up, send() returns { sent: false } and the caller decides what
// to do (an invite shows the link to copy instead).
const nodemailer = require('nodemailer');
const config = require('../config');
const { query } = require('../db');

const configured = () => Boolean(config.smtp.host && config.smtp.user && config.mailFrom);

/* ---------- CONNECTION ---------- */
let transport = null;
function getTransport() {
  if (!transport) {
    transport = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.port === 465,
      auth: { user: config.smtp.user, pass: config.smtp.password },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    });
  }
  return transport;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const strip = (t) => t.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;/g, "'");

/* ---------- LAYOUT ---------- */
// Email clients ignore stylesheets, so email HTML keeps its styles inline.
// block: { html, text } for a receipt or a code, shown under the paragraphs.
// button + link are optional.
function layout({ heading, paragraphs = [], block, button, link, footer = [] }) {
  const p = (t) => `<p style="margin:0 0 16px;font:16px/1.5 Arial,sans-serif;color:#231A14">${t}</p>`;
  const small = (t) => `<p style="margin:0 0 10px;font:13px/1.5 Arial,sans-serif;color:#6B5A4C">${t}</p>`;
  const buttonHtml = link
    ? `<p style="margin:8px 0 24px"><a href="${esc(link)}" style="display:inline-block;padding:14px 24px;background:#231A14;color:#FFF1D6;border-radius:12px;text-decoration:none;font:bold 17px Arial,sans-serif">${esc(button)}</a></p>`
    : '';
  const linkHelp = link
    ? `<p style="margin:0;font:13px/1.5 Arial,sans-serif;color:#6B5A4C">Button not working? Copy this link into your browser:<br><span style="color:#231A14;word-break:break-all">${esc(link)}</span></p>`
    : '';
  const html = `<!doctype html><html><body style="margin:0;background:#ECE7DE;padding:24px">
<div style="max-width:560px;margin:0 auto;background:#FFF1D6;border-radius:12px;padding:32px">
<p style="margin:0 0 20px;font:bold 20px Arial,sans-serif;color:#231A14">patty pay</p>
<h1 style="margin:0 0 18px;font:bold 26px/1.2 Arial,sans-serif;color:#231A14">${esc(heading)}</h1>
${paragraphs.map(p).join('\n')}
${block ? block.html : ''}
${buttonHtml}
${footer.map(small).join('\n')}
${linkHelp}
</div></body></html>`;
  const text = [
    heading,
    '',
    ...paragraphs.map(strip),
    ...(block ? ['', block.text] : []),
    ...(link ? ['', `${button}: ${link}`] : []),
    '',
    ...footer.map(strip),
  ].join('\n');
  return { html, text };
}

/* ---------- RECEIPT-AND-CODE-BLOCKS ---------- */
// lines: [[label, amount], ...], the last one is the total.
function receiptBlock({ title, when, lines, meta }) {
  const row = ([label, amount], last) =>
    `<tr><td style="padding:${last ? '10px' : '5px'} 0 5px;font:${last ? 'bold 19px' : '15px'} Arial,sans-serif;color:#231A14;${last ? 'border-top:2px solid #231A14' : ''}">${esc(label)}</td>` +
    `<td align="right" style="padding:${last ? '10px' : '5px'} 0 5px;font:${last ? 'bold 19px' : '15px'} Arial,sans-serif;color:#231A14;${last ? 'border-top:2px solid #231A14' : ''}">${esc(amount)}</td></tr>`;
  const html = `<div style="background:#FFFAF0;border:3px solid #231A14;border-radius:16px;padding:20px 22px;margin:0 0 18px">
<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
<tr><td style="padding:0 0 10px;font:bold 18px Arial,sans-serif;color:#231A14">${esc(title)}</td><td align="right" style="padding:0 0 10px;font:13px Arial,sans-serif;color:#6B5A4C">${esc(when)}</td></tr>
${lines.map((l, i) => row(l, i === lines.length - 1)).join('\n')}
</table>
${meta.map((m) => `<p style="margin:10px 0 0;font:13px/1.5 Arial,sans-serif;color:#6B5A4C">${esc(m)}</p>`).join('\n')}
</div>`;
  const text = [`${title} · ${when}`, ...lines.map(([label, amount]) => `${label}: ${amount}`), ...meta].join('\n');
  return { html, text };
}

function codeBlock({ code, note }) {
  const html = `<div style="background:#FFFAF0;border:3px solid #231A14;border-radius:16px;padding:18px;margin:0 0 18px;text-align:center">
<p style="margin:0;font:bold 44px 'Courier New',monospace;letter-spacing:6px;color:#231A14">${esc(code)}</p>
<p style="margin:6px 0 0;font:13px Arial,sans-serif;color:#6B5A4C">${esc(note)}</p>
</div>`;
  return { html, text: `Your code: ${code} (${note})` };
}

/* ---------- SEND ---------- */
// devLog: when email isn't set up and this isn't the live site, print the
// email in the terminal and count it as sent, so receipts and free codes
// can be tried locally.
async function send({ to, subject, devLog = false, ...content }) {
  const { html, text } = layout(content);
  if (!configured()) {
    if (devLog && config.env !== 'production') {
      console.log(`\n--- email (not sent: SMTP isn't set up) ---\nTo: ${to}\nSubject: ${subject}\n\n${text}\n---\n`);
      return { sent: true, logged: true };
    }
    return { sent: false, reason: 'not_configured' };
  }
  try {
    await getTransport().sendMail({ from: `Patty Pay <${config.mailFrom}>`, to, subject, html, text });
    return { sent: true };
  } catch (err) {
    console.error('email failed', err.message);
    await query('INSERT INTO error_log (method, path, message) VALUES (?, ?, ?)', ['MAIL', to.replace(/^[^@]+/, '…'), `email failed: ${err.message}`.slice(0, 500)]).catch(() => {});
    return { sent: false, reason: 'failed' };
  }
}

// Can this server send an email right now (or print it, when testing)?
const canSend = () => configured() || config.env !== 'production';

module.exports = { send, configured, canSend, esc, receiptBlock, codeBlock };
