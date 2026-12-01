// End-to-end check against a real Postgres. Starts the server, walks through sign-up,
// verification, login, sharing, resets and deletion, and checks the security boundaries.
//   DATABASE_URL=postgres://... node tubetime/test/smoke.js
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert/strict');

const PORT = 3999;
const ORIGIN = `http://localhost:${PORT}`;
const BASE = `${ORIGIN}/tubetime`;
const MAIL = path.join(os.tmpdir(), `tt-mail-${process.pid}.jsonl`);
fs.writeFileSync(MAIL, '');

const lastMail = to => fs.readFileSync(MAIL, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter(m => m.to === to).pop();
const tokenFrom = url => new URL(url).searchParams.get('token');

// Minimal browser: keeps cookies, sends Origin like a real same-site request.
function client() {
  const jar = {};
  return async function req(method, p, body, { origin = ORIGIN } = {}) {
    const headers = { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') };
    if (origin) headers.origin = origin;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const r = await fetch(BASE + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) {
      const [kv, ...attrs] = c.split(';');
      const [k, v] = kv.split('=');
      if (attrs.some(a => /max-age=0/i.test(a))) delete jar[k]; else jar[k] = v;
    }
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text, headers: r.headers };
  };
}

let passed = 0;
async function step(name, fn) { await fn(); passed++; console.log('  ✓', name); }

async function signUpAndVerify(c, email, name) {
  const r = await c('POST', '/auth/signup', { email, password: 'correct horse battery', name });
  assert.equal(r.status, 200);
  const v = await c('POST', '/auth/verify', { token: tokenFrom(lastMail(email).url) });
  assert.equal(v.status, 200);
}

(async () => {
  const server = spawn(process.execPath, [path.join(__dirname, 'serve.js')], {
    env: { ...process.env, PORT, TUBETIME_URL: BASE, TUBETIME_MAIL_LOG_FILE: MAIL },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((res, rej) => { server.stdout.on('data', d => /on http/.test(d) && res()); server.on('exit', rej); });
  const stamp = Date.now();
  const A = `parent.a.${stamp}@example.com`, B = `parent.b.${stamp}@example.com`, C = `stranger.${stamp}@example.com`;
  const a = client(), b = client(), c = client(), anon = client();
  let kid, ev, invite;

  try {
    await step('signed-out visitors are sent to /login', async () => {
      const r = await anon('GET', '/');
      assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/tubetime/login');
      assert.equal((await anon('GET', '/api/children')).status, 401);
    });
    await step('security headers are set', async () => {
      const r = await anon('GET', '/login');
      assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
      assert.equal(r.headers.get('x-frame-options'), 'DENY');
      assert.match(r.text, /Tube<b>Time<\/b>/);
      assert.match(r.text, /href="\/tubetime\/app.css"/);
      assert.equal((await anon('GET', '/app.css')).status, 200);
    });
    await step('weak passwords are refused', async () => {
      assert.equal((await a('POST', '/auth/signup', { email: A, password: 'short' })).status, 400);
      assert.equal((await a('POST', '/auth/signup', { email: A, password: '1234567890' })).status, 400);
    });
    await step('sign-up sends a confirmation email; login waits for it', async () => {
      const r = await a('POST', '/auth/signup', { email: A.toUpperCase(), password: 'correct horse battery', name: 'Alex' });
      assert.equal(r.status, 200);
      assert.match(lastMail(A).url, /\/verify\?token=/);
      const l = await a('POST', '/auth/login', { email: A, password: 'correct horse battery' });
      assert.equal(l.status, 403); assert.equal(l.json.unverified, true);
    });
    await step('cross-site POSTs are blocked', async () => {
      assert.equal((await a('POST', '/auth/login', { email: A, password: 'x' }, { origin: 'https://evil.example' })).status, 403);
      assert.equal((await a('POST', '/auth/login', { email: A, password: 'x' }, { origin: null })).status, 403);
    });
    await step('confirmation link signs you in, and works only once', async () => {
      const token = tokenFrom(lastMail(A).url);
      assert.equal((await a('POST', '/auth/verify', { token })).status, 200);
      assert.equal((await a('GET', '/auth/me')).json.user.email, A);
      assert.equal((await anon('POST', '/auth/verify', { token })).status, 400);
    });
    await step('wrong password fails with a generic message; unknown email looks the same', async () => {
      const w = await anon('POST', '/auth/login', { email: A, password: 'wrong password!!' });
      const u = await anon('POST', '/auth/login', { email: 'nobody.' + A, password: 'wrong password!!' });
      assert.equal(w.status, 401); assert.equal(u.status, 401); assert.equal(w.json.error, u.json.error);
    });
    await step('signing up with a taken email reveals nothing', async () => {
      const r = await anon('POST', '/auth/signup', { email: A, password: 'another good password' });
      assert.equal(r.status, 200);
      assert.match(lastMail(A).text, /already have an account/);
    });
    await step('add a child and log, edit and delete entries', async () => {
      kid = (await a('POST', '/api/children', { name: '  Tara  ' })).json.child;
      assert.equal(kid.name, 'Tara');
      const p = await a('POST', `/api/children/${kid.id}/events`, { at: new Date().toISOString(), kind: 'new', side: 'L', length_cm: 22.25 });
      assert.equal(p.status, 201); ev = p.json.event; assert.equal(ev.length_cm, 22.3); assert.equal(ev.by, 'Alex');
      assert.equal((await a('POST', `/api/children/${kid.id}/events`, { at: new Date(Date.now() + 3600e3).toISOString(), kind: 'new', side: 'L' })).status, 400);
      assert.equal((await a('POST', `/api/children/${kid.id}/events`, { at: new Date().toISOString(), kind: 'nope', side: 'L' })).status, 400);
      assert.equal((await a('PATCH', `/api/children/${kid.id}/events/${ev.id}`, { side: 'R', note: 'taped well' })).json.event.side, 'R');
      const tmp = (await a('POST', `/api/children/${kid.id}/events`, { at: new Date().toISOString(), kind: 'same', side: 'R' })).json.event;
      assert.equal((await a('DELETE', `/api/children/${kid.id}/events/${tmp.id}`)).status, 200);
      assert.equal((await a('GET', `/api/children/${kid.id}/events`)).json.events.length, 1);
    });
    await step("another family can't see or touch this child", async () => {
      await signUpAndVerify(c, C, 'Casey');
      assert.equal((await c('GET', `/api/children/${kid.id}/events`)).status, 404);
      assert.equal((await c('PATCH', `/api/children/${kid.id}/events/${ev.id}`, { side: 'L' })).status, 404);
      assert.equal((await c('DELETE', `/api/children/${kid.id}`)).status, 404);
      assert.equal((await c('POST', `/api/children/${kid.id}/invites`, {})).status, 404);
      const cKid = (await c('POST', '/api/children', { name: 'Other' })).json.child;
      // Event id from one child can't be reached through another child's URL.
      assert.equal((await c('DELETE', `/api/children/${cKid.id}/events/${ev.id}`)).status, 404);
      assert.equal((await c('GET', '/api/children')).json.children.length, 1);
    });
    await step('invite a carer by link; it works once', async () => {
      invite = (await a('POST', `/api/children/${kid.id}/invites`, {})).json.url;
      const token = tokenFrom(invite);
      assert.equal((await anon('GET', '/api/invites/' + token)).json.child, 'Tara');
      await signUpAndVerify(b, B, 'Blair');
      assert.equal((await b('POST', '/api/invites/accept', { token })).json.child_id, kid.id);
      assert.equal((await c('POST', '/api/invites/accept', { token })).status, 404);
      assert.equal((await b('GET', `/api/children/${kid.id}/events`)).json.events.length, 1);
      assert.equal((await b('POST', `/api/children/${kid.id}/events`, { at: new Date().toISOString(), kind: 'same', side: 'L' })).json.event.by, 'Blair');
    });
    await step("carers can log but can't delete the child, invite, or remove others", async () => {
      assert.equal((await b('DELETE', `/api/children/${kid.id}`)).status, 403);
      assert.equal((await b('POST', `/api/children/${kid.id}/invites`, {})).status, 403);
      const aId = (await a('GET', '/auth/me')).json.user.id;
      assert.equal((await b('DELETE', `/api/children/${kid.id}/members/${aId}`)).status, 403);
      assert.equal((await a('DELETE', `/api/children/${kid.id}/members/${aId}`)).status, 400); // last owner can't leave
    });
    await step('password reset signs out other sessions', async () => {
      const other = client();
      assert.equal((await other('POST', '/auth/login', { email: B, password: 'correct horse battery' })).status, 200);
      await anon('POST', '/auth/forgot', { email: B });
      const token = tokenFrom(lastMail(B).url);
      assert.equal((await anon('POST', '/auth/reset', { token, password: 'short' })).status, 400);
      assert.equal((await b('POST', '/auth/reset', { token, password: 'a brand new passphrase' })).status, 200);
      assert.equal((await other('GET', '/auth/me')).status, 401);
      assert.equal((await b('GET', '/auth/me')).status, 200);
      assert.equal((await anon('POST', '/auth/login', { email: B, password: 'correct horse battery' })).status, 401);
      assert.equal((await anon('POST', '/auth/reset', { token, password: 'yet another passphrase' })).status, 400);
    });
    await step('owner can remove a carer', async () => {
      const bId = (await b('GET', '/auth/me')).json.user.id;
      assert.equal((await a('DELETE', `/api/children/${kid.id}/members/${bId}`)).status, 200);
      assert.equal((await b('GET', `/api/children/${kid.id}/events`)).status, 404);
    });
    await step('export includes the log', async () => {
      const r = await a('GET', '/api/export');
      assert.equal(r.json.children[0].events.length, 2);
    });
    await step('repeated wrong passwords get rate limited', async () => {
      let last;
      for (let i = 0; i < 11; i++) last = await anon('POST', '/auth/login', { email: C, password: 'wrong password ' + i });
      assert.equal(last.status, 429);
    });
    await step('deleting an account removes children only they could see', async () => {
      assert.equal((await a('POST', '/auth/delete-account', { confirm_email: 'nope' })).status, 400);
      assert.equal((await a('POST', '/auth/delete-account', { confirm_email: A })).status, 200);
      assert.equal((await a('GET', '/auth/me')).status, 401);
      assert.equal((await anon('POST', '/auth/login', { email: A, password: 'correct horse battery' })).status, 401);
    });
    await step('logout ends the session', async () => {
      assert.equal((await c('POST', '/auth/logout', {})).status, 200);
      assert.equal((await c('GET', '/auth/me')).status, 401);
    });
    console.log(`\n${passed} checks passed`);
  } catch (e) {
    console.error('\n✗ FAILED after', passed, 'checks:\n', e);
    process.exitCode = 1;
  } finally {
    server.kill();
    fs.rmSync(MAIL, { force: true });
  }
})();
