// Accounts: email + password (with email verification and resets), Google and Facebook sign-in,
// and cookie sessions. Mounted at /auth.
const express = require('express');
const crypto = require('crypto');
const config = require('./config');
const { pool } = require('./db');
const mail = require('./mail');
const S = require('./security');

const router = express.Router();
router.use(express.json({ limit: '10kb' }));
router.use(S.sameOrigin);

const SESSION_MS = 30 * 24 * 3600e3;
const DAY = 24 * 3600e3;

// ---------- sessions ----------
async function startSession(req, res, userId) {
  const token = S.newToken();
  await pool.query(
    `INSERT INTO tt_sessions (token_hash, user_id, expires_at, user_agent) VALUES ($1, $2, now() + $3 * interval '1 millisecond', $4)`,
    [S.sha256(token), userId, SESSION_MS, String(req.get('user-agent') || '').slice(0, 200)]);
  S.setCookie(res, S.SESSION_COOKIE, token, { maxAge: SESSION_MS });
}

// Attaches req.user when the session cookie is valid. Sessions slide forward once a day.
async function loadUser(req, res, next) {
  const token = S.parseCookies(req)[S.SESSION_COOKIE];
  if (!token) return next();
  try {
    const { rows } = await pool.query(
      `SELECT s.last_seen_at, u.id, u.email, u.name, u.password_hash IS NOT NULL AS has_password
         FROM tt_sessions s JOIN tt_users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.expires_at > now()`, [S.sha256(token)]);
    if (rows[0]) {
      const { last_seen_at, ...user } = rows[0];
      req.user = { ...user, id: Number(user.id) };
      req.sessionHash = S.sha256(token);
      if (Date.now() - new Date(last_seen_at) > DAY) {
        await pool.query(`UPDATE tt_sessions SET last_seen_at = now(), expires_at = now() + $2 * interval '1 millisecond' WHERE token_hash = $1`,
          [req.sessionHash, SESSION_MS]);
        S.setCookie(res, S.SESSION_COOKIE, token, { maxAge: SESSION_MS });
      }
    } else S.clearCookie(res, S.SESSION_COOKIE);
    next();
  } catch (e) { next(e); }
}

const requireUser = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Please sign in' }));

// ---------- one-time email tokens ----------
async function makeToken(userId, purpose, ms) {
  const token = S.newToken();
  if (purpose === 'reset') await pool.query(`UPDATE tt_user_tokens SET used_at = now() WHERE user_id = $1 AND purpose = 'reset' AND used_at IS NULL`, [userId]);
  await pool.query(`INSERT INTO tt_user_tokens (token_hash, user_id, purpose, expires_at) VALUES ($1, $2, $3, now() + $4 * interval '1 millisecond')`,
    [S.sha256(token), userId, purpose, ms]);
  return token;
}
// Marks the token used and returns its user id, or null if it's unknown, used or expired.
async function useToken(token, purpose) {
  const { rows } = await pool.query(
    `UPDATE tt_user_tokens SET used_at = now() WHERE token_hash = $1 AND purpose = $2 AND used_at IS NULL AND expires_at > now() RETURNING user_id`,
    [S.sha256(String(token || '')), purpose]);
  return rows[0] ? Number(rows[0].user_id) : null;
}

async function sendVerify(user) {
  const token = await makeToken(user.id, 'verify', 2 * DAY);
  await mail.send({
    to: user.email, subject: `Confirm your email for ${config.APP_NAME}`,
    text: `Hi${user.name ? ' ' + user.name : ''}! Tap below to confirm your email and finish setting up ${config.APP_NAME}.\n\nIf you didn't sign up, you can ignore this email.`,
    button: { label: 'Confirm my email', url: `${config.APP_URL}/verify?token=${token}` },
  });
}
async function sendReset(user, intro) {
  const token = await makeToken(user.id, 'reset', 3600e3);
  await mail.send({
    to: user.email, subject: `Reset your ${config.APP_NAME} password`,
    text: `${intro || 'Someone (hopefully you) asked to reset your password.'} This link works for one hour.\n\nIf it wasn't you, ignore this email and nothing changes.`,
    button: { label: 'Choose a new password', url: `${config.APP_URL}/reset?token=${token}` },
  });
}

const wrap = fn => (req, res, next) => fn(req, res, next).catch(next);
const tooMany = res => res.status(429).json({ error: 'Too many tries. Wait a few minutes and try again.' });
const CHECK_EMAIL = { ok: true, message: 'Check your email for a link to continue.' };

// ---------- email + password ----------
router.post('/signup', wrap(async (req, res) => {
  const ip = S.clientIp(req);
  if (S.limited(`signup:${ip}`, 10, 3600e3)) return tooMany(res);
  const email = S.normEmail(req.body.email);
  const name = String(req.body.name || '').trim().slice(0, 80) || null;
  if (!S.validEmail(email)) return res.status(400).json({ error: 'Enter a valid email' });
  const bad = S.passwordProblem(req.body.password, email);
  if (bad) return res.status(400).json({ error: bad });
  if (S.limited(`mail:${email}`, 5, 3600e3)) return res.json(CHECK_EMAIL);

  const hash = await S.hashPassword(req.body.password);
  const { rows } = await pool.query(
    `INSERT INTO tt_users (email, name, password_hash) VALUES ($1, $2, $3) ON CONFLICT (email) DO NOTHING RETURNING id, email, name`,
    [email, name, hash]);
  if (rows[0]) await sendVerify({ ...rows[0], id: Number(rows[0].id) });
  else {
    // Same answer either way, so signup can't be used to find out who has an account.
    const { rows: [u] } = await pool.query('SELECT id, email, name, email_verified_at FROM tt_users WHERE email = $1', [email]);
    if (u.email_verified_at) await sendReset({ ...u, id: Number(u.id) }, 'Someone tried to sign up with this email, but you already have an account. If you forgot your password, you can set a new one.');
    else await sendVerify({ ...u, id: Number(u.id) });
  }
  res.json(CHECK_EMAIL);
}));

router.post('/verify', wrap(async (req, res) => {
  const userId = await useToken(req.body.token, 'verify');
  if (!userId) return res.status(400).json({ error: 'That link has expired or was already used. Try signing in.' });
  await pool.query('UPDATE tt_users SET email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1', [userId]);
  await startSession(req, res, userId);
  res.json({ ok: true });
}));

router.post('/resend-verification', wrap(async (req, res) => {
  const email = S.normEmail(req.body.email);
  if (S.limited(`mail:${email}`, 5, 3600e3) || S.limited(`resend:${S.clientIp(req)}`, 20, 3600e3)) return res.json(CHECK_EMAIL);
  const { rows: [u] } = await pool.query('SELECT id, email, name FROM tt_users WHERE email = $1 AND email_verified_at IS NULL', [email]);
  if (u) await sendVerify({ ...u, id: Number(u.id) });
  res.json(CHECK_EMAIL);
}));

router.post('/login', wrap(async (req, res) => {
  const ip = S.clientIp(req);
  const email = S.normEmail(req.body.email);
  const password = String(req.body.password || '');
  if (S.limited(`login-ip:${ip}`, 50, 15 * 60e3) || S.limited(`login:${email}`, 10, 15 * 60e3)) return tooMany(res);
  const { rows: [u] } = await pool.query('SELECT id, password_hash, email_verified_at FROM tt_users WHERE email = $1', [email]);
  const ok = u && u.password_hash ? await S.verifyPassword(password, u.password_hash) : (await S.burnPasswordCheck(password), false);
  if (!ok) return res.status(401).json({ error: 'That email and password don’t match. If you usually use Google or Facebook, use that button instead.' });
  if (!u.email_verified_at) {
    if (!S.limited(`mail:${email}`, 5, 3600e3)) await sendVerify({ id: Number(u.id), email });
    return res.status(403).json({ error: 'Confirm your email first. We just sent a fresh link.', unverified: true });
  }
  await startSession(req, res, Number(u.id));
  res.json({ ok: true });
}));

router.post('/forgot', wrap(async (req, res) => {
  const email = S.normEmail(req.body.email);
  if (S.limited(`forgot:${S.clientIp(req)}`, 20, 3600e3) || S.limited(`mail:${email}`, 5, 3600e3)) return res.json(CHECK_EMAIL);
  const { rows: [u] } = await pool.query('SELECT id, email FROM tt_users WHERE email = $1', [email]);
  if (u) await sendReset({ ...u, id: Number(u.id) });
  res.json(CHECK_EMAIL);
}));

router.post('/reset', wrap(async (req, res) => {
  const bad = S.passwordProblem(req.body.password);
  if (bad) return res.status(400).json({ error: bad });
  const userId = await useToken(req.body.token, 'reset');
  if (!userId) return res.status(400).json({ error: 'That reset link has expired or was already used. Ask for a new one.' });
  const hash = await S.hashPassword(req.body.password);
  // Resetting proves control of the email; sign out everywhere else.
  await pool.query('UPDATE tt_users SET password_hash = $2, email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1', [userId, hash]);
  await pool.query('DELETE FROM tt_sessions WHERE user_id = $1', [userId]);
  await startSession(req, res, userId);
  res.json({ ok: true });
}));

router.post('/logout', wrap(async (req, res) => {
  if (req.sessionHash) await pool.query('DELETE FROM tt_sessions WHERE token_hash = $1', [req.sessionHash]);
  S.clearCookie(res, S.SESSION_COOKIE);
  res.json({ ok: true });
}));

router.get('/providers', (req, res) => res.json({ google: !!config.google, facebook: !!config.facebook }));

router.get('/me', requireUser, wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT provider FROM tt_identities WHERE user_id = $1', [req.user.id]);
  res.json({ user: { ...req.user, providers: rows.map(r => r.provider) } });
}));

router.post('/change-password', requireUser, wrap(async (req, res) => {
  if (S.limited(`chpw:${req.user.id}`, 10, 15 * 60e3)) return tooMany(res);
  const { rows: [u] } = await pool.query('SELECT password_hash FROM tt_users WHERE id = $1', [req.user.id]);
  if (u.password_hash && !(await S.verifyPassword(String(req.body.current || ''), u.password_hash)))
    return res.status(400).json({ error: 'Your current password isn’t right' });
  const bad = S.passwordProblem(req.body.password, req.user.email);
  if (bad) return res.status(400).json({ error: bad });
  await pool.query('UPDATE tt_users SET password_hash = $2 WHERE id = $1', [req.user.id, await S.hashPassword(req.body.password)]);
  await pool.query('DELETE FROM tt_sessions WHERE user_id = $1 AND token_hash <> $2', [req.user.id, req.sessionHash]);
  res.json({ ok: true });
}));

router.post('/sign-out-everywhere', requireUser, wrap(async (req, res) => {
  await pool.query('DELETE FROM tt_sessions WHERE user_id = $1', [req.user.id]);
  S.clearCookie(res, S.SESSION_COOKIE);
  res.json({ ok: true });
}));

// Deletes the account. Children nobody else can see are deleted with their logs;
// shared children stay with the other carers (one is promoted to owner if needed).
router.post('/delete-account', requireUser, wrap(async (req, res) => {
  if (S.normEmail(req.body.confirm_email) !== req.user.email) return res.status(400).json({ error: 'Type your email to confirm' });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const { rows: kids } = await c.query('SELECT child_id FROM tt_memberships WHERE user_id = $1', [req.user.id]);
    for (const { child_id } of kids) {
      const { rows: others } = await c.query(
        'SELECT user_id, role FROM tt_memberships WHERE child_id = $1 AND user_id <> $2 ORDER BY (role = \'owner\') DESC, created_at', [child_id, req.user.id]);
      if (!others.length) await c.query('DELETE FROM tt_children WHERE id = $1', [child_id]);
      else if (others[0].role !== 'owner') await c.query('UPDATE tt_memberships SET role = \'owner\' WHERE child_id = $1 AND user_id = $2', [child_id, others[0].user_id]);
    }
    await c.query('DELETE FROM tt_users WHERE id = $1', [req.user.id]);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  S.clearCookie(res, S.SESSION_COOKIE);
  res.json({ ok: true });
}));

// ---------- Google and Facebook ----------
const OAUTH_COOKIE = config.secure ? '__Host-tt_oauth' : 'tt_oauth';
const safeReturn = p => (typeof p === 'string' && /^\/(?![/\\])[\w\-./?=&%]*$/.test(p) && p.length < 300 ? p : config.BASE + '/');
const callbackUrl = provider => `${config.APP_URL}/auth/${provider}/callback`;

const PROVIDERS = {
  google: {
    authorize(state, challenge) {
      return 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
        client_id: config.google.id, redirect_uri: callbackUrl('google'), response_type: 'code',
        scope: 'openid email profile', state, code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account',
      });
    },
    async profile(code, verifier) {
      const t = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code, client_id: config.google.id, client_secret: config.google.secret,
          redirect_uri: callbackUrl('google'), grant_type: 'authorization_code', code_verifier: verifier }),
      }).then(r => r.json());
      if (!t.access_token) throw new Error('Google token exchange failed');
      // Fetched straight from Google over TLS with the fresh token, so no JWT verification is needed.
      const p = await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { authorization: `Bearer ${t.access_token}` } }).then(r => r.json());
      if (!p.sub) throw new Error('Google profile failed');
      return { subject: p.sub, email: p.email, emailVerified: p.email_verified === true, name: p.given_name || p.name };
    },
  },
  facebook: {
    authorize(state) {
      return 'https://www.facebook.com/v21.0/dialog/oauth?' + new URLSearchParams({
        client_id: config.facebook.id, redirect_uri: callbackUrl('facebook'), response_type: 'code', scope: 'email,public_profile', state,
      });
    },
    async profile(code) {
      const t = await fetch('https://graph.facebook.com/v21.0/oauth/access_token?' + new URLSearchParams({
        client_id: config.facebook.id, client_secret: config.facebook.secret, redirect_uri: callbackUrl('facebook'), code,
      })).then(r => r.json());
      if (!t.access_token) throw new Error('Facebook token exchange failed');
      const proof = crypto.createHmac('sha256', config.facebook.secret).update(t.access_token).digest('hex');
      const p = await fetch('https://graph.facebook.com/v21.0/me?' + new URLSearchParams({
        fields: 'id,first_name,email', access_token: t.access_token, appsecret_proof: proof,
      })).then(r => r.json());
      if (!p.id) throw new Error('Facebook profile failed');
      // Facebook only returns an email the person has confirmed with Facebook.
      return { subject: p.id, email: p.email, emailVerified: !!p.email, name: p.first_name };
    },
  },
};

router.get('/:provider(google|facebook)', wrap(async (req, res) => {
  const provider = req.params.provider;
  if (!config[provider]) return res.redirect(config.BASE + '/login?error=' + encodeURIComponent(`${provider} sign-in isn't set up`));
  const state = S.newToken();
  const verifier = S.newToken();
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  await pool.query(`INSERT INTO tt_oauth_states (state_hash, provider, verifier, return_to, expires_at) VALUES ($1, $2, $3, $4, now() + interval '10 minutes')`,
    [S.sha256(state), provider, verifier, safeReturn(req.query.next)]);
  // The cookie ties the callback to this browser, which stops login-CSRF.
  S.setCookie(res, OAUTH_COOKIE, state, { maxAge: 10 * 60e3 });
  res.redirect(PROVIDERS[provider].authorize(state, challenge));
}));

router.get('/:provider(google|facebook)/callback', wrap(async (req, res) => {
  const provider = req.params.provider;
  const fail = msg => res.redirect(config.BASE + '/login?error=' + encodeURIComponent(msg));
  const state = String(req.query.state || '');
  const cookieState = S.parseCookies(req)[OAUTH_COOKIE];
  S.clearCookie(res, OAUTH_COOKIE);
  if (req.query.error) return fail('Sign-in was cancelled');
  if (!state || !cookieState || state.length !== cookieState.length || !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(cookieState)))
    return fail('Sign-in expired. Please try again.');
  const { rows: [st] } = await pool.query('DELETE FROM tt_oauth_states WHERE state_hash = $1 AND provider = $2 AND expires_at > now() RETURNING verifier, return_to',
    [S.sha256(state), provider]);
  if (!st) return fail('Sign-in expired. Please try again.');

  let p;
  try { p = await PROVIDERS[provider].profile(String(req.query.code || ''), st.verifier); }
  catch (e) { console.error(`[auth] ${provider}:`, e.message); return fail(`Couldn't sign in with ${provider === 'google' ? 'Google' : 'Facebook'}`); }

  const userId = await userForIdentity(provider, p);
  if (!userId) return fail(`${provider === 'google' ? 'Google' : 'Facebook'} didn't share a confirmed email, so we can't make an account. Try another way.`);
  await startSession(req, res, userId);
  res.redirect(st.return_to || config.BASE + '/');
}));

// Finds or creates the user for a provider login.
async function userForIdentity(provider, p) {
  const { rows: [known] } = await pool.query('SELECT user_id FROM tt_identities WHERE provider = $1 AND subject = $2', [provider, p.subject]);
  if (known) return Number(known.user_id);
  const email = S.normEmail(p.email);
  if (!email || !p.emailVerified || !S.validEmail(email)) return null;

  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const { rows: [existing] } = await c.query('SELECT id, email_verified_at FROM tt_users WHERE email = $1 FOR UPDATE', [email]);
    let id;
    if (existing) {
      id = Number(existing.id);
      if (!existing.email_verified_at) {
        // Someone signed up with this email but never proved they own it. The provider just did,
        // so drop that unproven password and its sessions (stops "pre-account takeover").
        await c.query('UPDATE tt_users SET password_hash = NULL, email_verified_at = now() WHERE id = $1', [id]);
        await c.query('DELETE FROM tt_sessions WHERE user_id = $1', [id]);
      }
    } else {
      const { rows: [u] } = await c.query('INSERT INTO tt_users (email, name, email_verified_at) VALUES ($1, $2, now()) RETURNING id',
        [email, p.name ? String(p.name).slice(0, 80) : null]);
      id = Number(u.id);
    }
    await c.query('INSERT INTO tt_identities (provider, subject, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [provider, p.subject, id]);
    await c.query('COMMIT');
    return id;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

module.exports = { router, loadUser, requireUser };
