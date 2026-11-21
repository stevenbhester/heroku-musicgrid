// Sends "game on!" notifications to iPhones through Apple's push service (APNs), using only Node's own
// http2 and crypto. It needs an APNs key from the Apple developer account, given to the server as:
//   RG_APNS_KEY      the .p8 file's text (line breaks may be written as \n)
//   RG_APNS_KEY_ID   the key's 10-character id
//   RG_APNS_TEAM_ID  the developer team id (default 7FR35W6Q64)
//   RG_APNS_TOPIC    the app's bundle id (default com.stevenhester.robggle)
// Without a key, configured() is false and nothing is sent. ROBGGLE_DEV=1 with no key pretends to send
// (and logs it), so the lobby's invite screen can be tried locally.
const http2 = require('http2');
const crypto = require('crypto');

const TEAM = process.env.RG_APNS_TEAM_ID || '7FR35W6Q64';
const TOPIC = process.env.RG_APNS_TOPIC || 'com.stevenhester.robggle';
const HOSTS = { production: 'https://api.push.apple.com', sandbox: 'https://api.sandbox.push.apple.com' };

const keyText = () => (process.env.RG_APNS_KEY || '').replace(/\\n/g, '\n').trim();
const fake = () => !!process.env.ROBGGLE_DEV && !keyText();
const configured = () => (!!keyText() && !!process.env.RG_APNS_KEY_ID) || fake();

// Apple wants a signed token that's under an hour old; one is reused for 40 minutes.
let jwt = null, jwtAt = 0;
function bearer() {
  const now = Math.floor(Date.now() / 1000);
  if (jwt && now - jwtAt < 2400) return jwt;
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = `${b64({ alg: 'ES256', kid: process.env.RG_APNS_KEY_ID })}.${b64({ iss: TEAM, iat: now })}`;
  const sig = crypto.sign('sha256', Buffer.from(head), { key: keyText(), dsaEncoding: 'ieee-p1363' }).toString('base64url');
  jwt = `${head}.${sig}`; jwtAt = now;
  return jwt;
}

// One connection per Apple host, opened when needed and dropped after a quiet minute.
const sessions = {};
function session(env) {
  let s = sessions[env];
  if (s && !s.closed && !s.destroyed) return s;
  s = http2.connect(HOSTS[env] || HOSTS.production);
  s.on('error', err => console.error(`[robggle push] ${env}: ${err.message}`));
  s.setTimeout(60000, () => s.close());
  sessions[env] = s;
  return s;
}

// Resolves to { ok } or { ok: false, gone, reason }. `gone` means the token is dead and should be forgotten.
function sendOne({ token, env }, payload, { collapse, ttl = 3600 } = {}) {
  if (fake()) { console.log('DEV push', env, token.slice(0, 8), JSON.stringify(payload)); return Promise.resolve({ ok: true }); }
  return new Promise(resolve => {
    let done = false;
    const finish = r => { if (!done) { done = true; resolve(r); } };
    try {
      const body = JSON.stringify(payload);
      const headers = {
        ':method': 'POST', ':path': `/3/device/${token}`,
        authorization: `bearer ${bearer()}`,
        'apns-topic': TOPIC, 'apns-push-type': 'alert', 'apns-priority': '10',
        'apns-expiration': String(Math.floor(Date.now() / 1000) + ttl),
        'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
      };
      if (collapse) headers['apns-collapse-id'] = collapse;
      const req = session(env).request(headers);
      let status = 0, text = '';
      req.on('response', h => { status = h[':status']; });
      req.on('data', d => { text += d; });
      req.on('end', () => {
        if (status === 200) return finish({ ok: true });
        let reason = '';
        try { reason = JSON.parse(text).reason || ''; } catch {}
        if (status === 403) jwt = null; // a stale or refused sign-in: make a new one next time
        finish({ ok: false, reason: reason || `HTTP ${status}`, gone: status === 410 || reason === 'BadDeviceToken' || reason === 'DeviceTokenNotForTopic' });
      });
      req.on('error', err => finish({ ok: false, reason: err.message }));
      req.setTimeout(8000, () => { req.close(); finish({ ok: false, reason: 'timeout' }); });
      req.end(body);
    } catch (err) { finish({ ok: false, reason: err.message }); }
  });
}

// "Game on!" for one lobby. Tapping it opens the app straight into that lobby (the code rides along).
function invitePayload({ from, code, playing }) {
  return {
    aps: {
      alert: { title: 'Robggle: game on!', body: playing ? `${from} has a game going. Tap to jump in.` : `${from} is setting up a game. Tap to join.` },
      sound: 'default', 'thread-id': 'robggle-invite',
    },
    code,
  };
}

module.exports = { configured, sendOne, invitePayload, _bearer: bearer };
