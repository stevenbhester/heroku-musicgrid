// Snuffed: a fantasy league for the TV show Survivor, mounted at /sv by server.js.
// Pages live in stevenbhester/stevenhester-com under /survivor. The game itself is engine.js
// (plain functions, tested by engine.test.js); this file is sign-in, storage and HTTP.
//
// A league is one row of sv_leagues: its whole state as JSON, changed under a row lock.
// Players sign in with the league code, a name and a 4 to 8 digit PIN, and get a token
// that every other call sends as x-sv-token.
//
//   GET  /sv/seasons                 the seasons a league can be made for
//   POST /sv/leagues                 { league, name, pin, season: 's51'|'custom', cast? } -> { code, token, playerId, name }
//   POST /sv/join                    { code, name, pin } -> the same; a known name signs in, a new one joins (before the draft)
//   GET  /sv/state?code=&v=          everything this player may see; { unchanged: true } when v is current
//   POST /sv/act                     { code, action: { type, ... } } -> the new state. Action types are listed in engine.js (ACTIONS)
//   GET  /sv/episode?code=           commissioner: this week's entered results, or the season's own (spoilers)
//   POST /sv/pin                     commissioner: { code, pid, pin } sets a player's PIN and signs them out

'use strict';
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { Pool } = require('pg');
const E = require('./engine');
const { listSeasons } = require('./seasons');

const router = express.Router();
router.use(cors({ origin: '*', methods: ['GET', 'POST'], allowedHeaders: ['content-type', 'x-sv-token'] }));
router.use(express.json({ limit: '64kb' }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
  max: 3, // it shares the database with MusicGrid's own pool
});
pool.on('error', e => console.error('[sv] idle db error:', e.message));

let ready = null;
function schema() {
  if (!ready) {
    ready = pool.query(`CREATE TABLE IF NOT EXISTS sv_leagues (
        code TEXT PRIMARY KEY,
        state JSONB NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        tick_at BIGINT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`)
      .catch(e => { ready = null; throw e; });
  }
  return ready;
}

// ---------- small things ----------

const CODE_LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';   // no vowels, so codes never spell words
const newCode = () => Array.from({ length: 5 }, () => CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)]).join('');
const cleanCode = c => String(c || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 5);
const newToken = () => crypto.randomBytes(24).toString('hex');
const hashPin = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');
const samePin = (pin, p) => {
  const a = Buffer.from(hashPin(pin, p.salt), 'hex'), b = Buffer.from(p.pinHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const goodPin = pin => /^\d{4,8}$/.test(String(pin || ''));
const clientIp = req => {
  const f = String(req.get('x-forwarded-for') || '').split(',').map(s => s.trim()).filter(Boolean);
  return f[f.length - 1] || req.ip || 'unknown';
};
const ctx = () => ({ now: Date.now(), rng: Math.random });

// Counts per key inside a window; used for wrong PINs and for new leagues.
function limiter(max, windowMs) {
  const hits = new Map();
  return {
    over(key) { const h = hits.get(key); return !!h && Date.now() - h.at < windowMs && h.n >= max; },
    clear(key) { hits.delete(key); },
    add(key) {
      const now = Date.now(); let h = hits.get(key);
      if (!h || now - h.at >= windowMs) { h = { at: now, n: 0 }; hits.set(key, h); }
      h.n++;
      if (hits.size > 5000) for (const [k, v] of hits) if (now - v.at >= windowMs) hits.delete(k);
    },
  };
}
const wrongPins = limiter(10, 15 * 60e3);     // per address and league
const wrongPinsFor = limiter(40, 60 * 60e3);   // per player, whatever the address: a 4 digit PIN cannot be walked through
const newLeagues = limiter(+process.env.SV_LEAGUES_PER_IP_DAY || 20, 24 * 3600e3);

const fail = (res, e) => {
  if (e instanceof E.GameError) return res.status(e.status).json({ error: e.message });
  console.error('[sv]', e);
  res.status(500).json({ error: 'Something went wrong on the server. Try again.' });
};

// ---------- storage ----------

async function save(db, S, version) {
  await db.query('UPDATE sv_leagues SET state = $2, version = $3, tick_at = $4, updated_at = now() WHERE code = $1',
    [S.code, JSON.stringify(S), version, E.nextTick(S)]);
}

// Load a league under its row lock, let time-based things happen, run fn, save. fn returns what to send back.
async function withLeague(code, fn) {
  await schema();
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const r = await db.query('SELECT state, version FROM sv_leagues WHERE code = $1 FOR UPDATE', [cleanCode(code)]);
    if (!r.rows.length) throw new E.GameError('No league has that code', 404);
    const S = r.rows[0].state;
    let version = r.rows[0].version, dirty = false;
    for (let i = 0; i < 40 && E.tick(S, ctx()); i++) dirty = true;
    const out = await fn(S, { touch: () => { dirty = true; }, version: () => version + (dirty ? 1 : 0) });
    if (dirty) await save(db, S, ++version);
    await db.query('COMMIT');
    return out;
  } catch (e) {
    await db.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { db.release(); }
}

function auth(S, req) {
  const token = String(req.get('x-sv-token') || '');
  const p = token.length >= 20 ? S.players.find(x => x.token === token) : null;
  if (!p) throw new E.GameError('Sign in again', 401);
  return p;
}
const viewFor = (S, pid, version) => ({ ...E.view(S, pid, Date.now()), v: version });

// ---------- routes ----------

router.get('/seasons', (req, res) => res.json({ seasons: listSeasons() }));

router.post('/leagues', async (req, res) => {
  try {
    const b = req.body || {}, ip = clientIp(req);
    if (newLeagues.over(ip)) throw new E.GameError('That is a lot of new leagues for one day. Try again tomorrow.', 429);
    if (!goodPin(b.pin)) throw new E.GameError('Choose a PIN of 4 to 8 digits');
    if (E.text(b.name, 20).length < 2) throw new E.GameError('Write a name of 2 letters or more');
    const seasonId = b.season === 'custom' ? 'custom' : String(b.season || 's51');
    await schema();
    for (let tries = 0; ; tries++) {
      const code = newCode(), now = Date.now();
      const S = E.newLeague({ code, name: b.league, seasonId, customCast: String(b.cast || '').slice(0, 4000), now });
      const salt = crypto.randomBytes(12).toString('hex'), token = newToken();
      const p = E.addPlayer(S, { name: b.name, pinHash: hashPin(b.pin, salt), salt, token, now });
      const r = await pool.query('INSERT INTO sv_leagues (code, state) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING', [code, JSON.stringify(S)]);
      if (r.rowCount) { newLeagues.add(ip); return res.json({ code, token, playerId: p.id, name: p.name }); }
      if (tries > 5) throw new Error('could not find a free league code');
    }
  } catch (e) { fail(res, e); }
});

router.post('/join', async (req, res) => {
  try {
    const b = req.body || {}, code = cleanCode(b.code), key = clientIp(req) + '|' + code;
    if (code.length !== 5) throw new E.GameError('A league code is 5 letters');
    if (wrongPins.over(key)) throw new E.GameError('Too many wrong PINs. Try again in 15 minutes.', 429);
    if (!goodPin(b.pin)) throw new E.GameError('A PIN is 4 to 8 digits');
    const out = await withLeague(code, (S, t) => {
      const known = E.findPlayerByName(S, b.name);
      if (known) {
        const who = code + '|' + known.id;
        if (wrongPinsFor.over(who)) throw new E.GameError(`Too many wrong PINs for ${known.name}. Try again in an hour, or ask your commissioner to set a new one.`, 429);
        if (!samePin(b.pin, known)) { wrongPins.add(key); wrongPinsFor.add(who); throw new E.GameError(`Wrong PIN for ${known.name}. If that is not you, join with a different name.`, 401); }
        return { code: S.code, token: known.token, playerId: known.id, name: known.name };
      }
      const salt = crypto.randomBytes(12).toString('hex'), token = newToken();
      const p = E.addPlayer(S, { name: b.name, pinHash: hashPin(b.pin, salt), salt, token, now: Date.now() });
      t.touch();
      return { code: S.code, token, playerId: p.id, name: p.name };
    });
    res.json(out);
  } catch (e) { fail(res, e); }
});

router.get('/state', async (req, res) => {
  try {
    await schema();
    const code = cleanCode(req.query.code), v = Number(req.query.v) || 0;
    const r = await pool.query('SELECT version, tick_at' + (v ? '' : ', state') + ' FROM sv_leagues WHERE code = $1', [code]);
    if (!r.rows.length) throw new E.GameError('No league has that code', 404);
    const row = r.rows[0], due = row.tick_at != null && Date.now() >= Number(row.tick_at);
    if (due) return res.json(await withLeague(code, (S, t) => viewFor(S, auth(S, req).id, t.version())));
    // nothing new: the token is not checked here, and nothing about the league is said
    if (v && v === row.version) return res.json({ unchanged: true, v, now: Date.now() });
    const S = row.state || (await pool.query('SELECT state FROM sv_leagues WHERE code = $1', [code])).rows[0].state;
    res.json(viewFor(S, auth(S, req).id, row.version));
  } catch (e) { fail(res, e); }
});

router.post('/act', async (req, res) => {
  try {
    const b = req.body || {};
    const out = await withLeague(b.code, (S, t) => {
      const me = auth(S, req);
      E.act(S, me.id, b.action || {}, ctx());
      t.touch();
      return viewFor(S, me.id, t.version());
    });
    res.json(out);
  } catch (e) { fail(res, e); }
});

router.get('/episode', async (req, res) => {
  try {
    const out = await withLeague(req.query.code, S => ({ ep: S.week, results: E.peekEpisode(S, auth(S, req).id) }));
    res.json(out);
  } catch (e) { fail(res, e); }
});

router.post('/pin', async (req, res) => {
  try {
    const b = req.body || {};
    if (!goodPin(b.pin)) throw new E.GameError('A PIN is 4 to 8 digits');
    await withLeague(b.code, (S, t) => {
      const me = auth(S, req);
      if (!me.commish) throw new E.GameError('Only the commissioner can do that', 403);
      const p = E.player(S, b.pid);
      if (!p) throw new E.GameError('Pick a player');
      p.salt = crypto.randomBytes(12).toString('hex');
      p.pinHash = hashPin(b.pin, p.salt);
      if (p.id !== me.id) p.token = newToken();     // signs their devices out
      wrongPinsFor.clear(S.code + '|' + p.id);
      t.touch();
    });
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});

module.exports = router;
