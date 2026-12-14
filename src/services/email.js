// Sends invite and password-reset emails through the cPanel mailbox set in
// SMTP_HOST / SMTP_USER / SMTP_PASSWORD. If email isn't set up, send()
// returns { sent: false } and the caller shows the link to copy instead.
const nodemailer = require('nodemailer');
const config = require('../config');
const { query } = require('../db');

const configured = () => Boolean(config.smtp.host && config.smtp.user && config.mailFrom);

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

// Email clients ignore stylesheets, so email HTML keeps its styles inline.
function layout({ heading, paragraphs, button, link, footer }) {
  const p = (t) => `<p style="margin:0 0 16px;font:16px/1.5 Arial,sans-serif;color:#231A14">${t}</p>`;
  const html = `<!doctype html><html><body style="margin:0;background:#ECE7DE;padding:24px">
<div style="max-width:560px;margin:0 auto;background:#FFF1D6;border-radius:12px;padding:32px">
<p style="margin:0 0 20px;font:bold 20px Arial,sans-serif;color:#231A14">patty pay</p>
<h1 style="margin:0 0 18px;font:bold 26px/1.2 Arial,sans-serif;color:#231A14">${esc(heading)}</h1>
${paragraphs.map(p).join('\n')}
<p style="margin:8px 0 24px"><a href="${esc(link)}" style="display:inline-block;padding:14px 24px;background:#231A14;color:#FFF1D6;border-radius:12px;text-decoration:none;font:bold 17px Arial,sans-serif">${esc(button)}</a></p>
${footer.map((t) => `<p style="margin:0 0 10px;font:13px/1.5 Arial,sans-serif;color:#6B5A4C">${t}</p>`).join('\n')}
<p style="margin:0;font:13px/1.5 Arial,sans-serif;color:#6B5A4C">Button not working? Copy this link into your browser:<br><span style="color:#231A14;word-break:break-all">${esc(link)}</span></p>
</div></body></html>`;
  const strip = (t) => t.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;/g, "'");
  const text = [heading, '', ...paragraphs.map(strip), '', `${button}: ${link}`, '', ...footer.map(strip)].join('\n');
  return { html, text };
}

async function send({ to, subject, ...content }) {
  if (!configured()) return { sent: false, reason: 'not_configured' };
  const { html, text } = layout(content);
  try {
    await getTransport().sendMail({ from: `Patty Pay <${config.mailFrom}>`, to, subject, html, text });
    return { sent: true };
  } catch (err) {
    console.error('email failed', err.message);
    await query('INSERT INTO error_log (method, path, message) VALUES (?, ?, ?)', ['MAIL', to.replace(/^[^@]+/, '…'), `email failed: ${err.message}`.slice(0, 500)]).catch(() => {});
    return { sent: false, reason: 'failed' };
  }
}

module.exports = { send, configured, esc };
