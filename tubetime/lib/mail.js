// Sends email through Resend (https://resend.com) when RESEND_API_KEY is set.
// Without it (local dev), emails are printed and optionally appended to MAIL_LOG_FILE.
const fs = require('fs');
const config = require('./config');

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function send({ to, subject, text, button }) {
  const html = `<div style="font-family:system-ui,sans-serif;font-size:16px;line-height:1.5;max-width:480px">
    ${text.split('\n\n').map(p => `<p>${esc(p)}</p>`).join('')}
    ${button ? `<p><a href="${esc(button.url)}" style="display:inline-block;background:#ff7aa2;color:#fff;padding:12px 20px;border-radius:999px;text-decoration:none;font-weight:700">${esc(button.label)}</a></p>
    <p style="color:#888;font-size:13px">Or paste this link into your browser:<br>${esc(button.url)}</p>` : ''}
    <p style="color:#888;font-size:13px">— ${esc(config.APP_NAME)}</p></div>`;
  const plain = text + (button ? `\n\n${button.label}: ${button.url}` : '');

  if (!config.mail.resendKey) {
    if (config.secure) throw new Error('RESEND_API_KEY is not set');
    console.log(`\n[mail] to ${to}: ${subject}\n${plain}\n`);
    if (config.mail.logFile) fs.appendFileSync(config.mail.logFile, JSON.stringify({ to, subject, text: plain, url: button?.url }) + '\n');
    return;
  }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${config.mail.resendKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: config.mail.from, to: [to], subject, html, text: plain }),
  });
  if (!r.ok) throw new Error(`Email failed (${r.status}): ${(await r.text()).slice(0, 200)}`);
}

module.exports = { send };
