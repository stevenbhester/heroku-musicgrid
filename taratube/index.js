// TaraTube: a private log of when Tara's NG tube is placed, mounted at /tt by server.js.
// Front end lives in stevenbhester/stevenhester-com under /taratube.
//
// Every route needs the family passcode in the x-tt-key header. The passcode is the
// TARATUBE_KEY config var, or ADMIN_KEY when that isn't set. With neither, everything
// answers 503. Wrong passcodes are limited per address so it can't be guessed.
//
//   GET    /tt/events        all placements, oldest first
//   POST   /tt/events        { at, kind: 'new'|'same', side: 'L'|'R', reason?, length_cm?, note? }
//                             reason: one or more of pulled, tape, aged, other, joined by commas ("pulled,aged")
//   PATCH  /tt/events/:id    any of the same fields
//   DELETE /tt/events/:id
//   GET    /tt/check         200 when the passcode is right
//
// Graduation is the moment Tara was done with tubes for good ("Operation Tube-Free" on the site).
// It is one saved timestamp. GET /tt/events returns it as `graduation` ({ at } or null).
//   POST   /tt/graduation    { at }  sets it; the first press wins and later ones get that time back
//   DELETE /tt/graduation    clears it, if she needs a tube again
//
// The other ending: Tara moves from NG tubes to a G-tube. It closes the NG log the same way, but it is
// a separate moment, so the tube-free one can still happen later. GET /tt/events returns it as `gtube`.
//   POST   /tt/gtube         { at }  sets it; the first press wins
//   DELETE /tt/gtube         clears it, if she needs an NG tube again
//
// Revealed awards: trophies that were earned but queued are opened one at a time from the cabinet.
// GET /tt/events returns them as `revealed` ({ trophyKey: time }).
//   POST   /tt/reveal        { key }  marks one as opened, for good; returns the whole list
//
// Settings shared by every phone. GET /tt/events returns them as `settings`.
//   POST   /tt/settings      { tube_days }  how many days a tube may stay in (1-120), or null to turn it off

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { Pool } = require('pg');

const router = express.Router();
router.use(cors({ origin: '*', methods: ['GET', 'POST', 'PATCH', 'DELETE'], allowedHeaders: ['content-type', 'x-tt-key'] }));
router.use(express.json({ limit: '10kb' }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
});
pool.on('error', e => console.error('[tt] idle db error:', e.message));

let ready = null;
function schema() {
  if (!ready) {
    ready = pool.query(`CREATE TABLE IF NOT EXISTS taratube_events (
        id BIGSERIAL PRIMARY KEY,
        at TIMESTAMPTZ NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('new', 'same')),
        side TEXT NOT NULL CHECK (side IN ('L', 'R')),
        length_cm NUMERIC(5,1),
        note TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now())`)
      .then(() => pool.query('CREATE INDEX IF NOT EXISTS taratube_events_at ON taratube_events (at)'))
      .then(() => pool.query('ALTER TABLE taratube_events ADD COLUMN IF NOT EXISTS reason TEXT'))
      .then(() => pool.query(`CREATE TABLE IF NOT EXISTS taratube_meta (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`))
      .catch(e => { ready = null; throw e; });
  }
  return ready;
}

// Wrong passcodes per address: 20 an hour.
const misses = new Map();
const clientIp = req => {
  const f = String(req.get('x-forwarded-for') || '').split(',').map(s => s.trim()).filter(Boolean);
  return f[f.length - 1] || req.ip || 'unknown';
};
const same = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};

router.use((req, res, next) => {
  if (req.method === 'OPTIONS') return next();
  const key = process.env.TARATUBE_KEY || process.env.ADMIN_KEY || '';
  if (!key) return res.status(503).json({ error: 'Set TARATUBE_KEY in the Heroku config vars' });
  const ip = clientIp(req);
  const now = Date.now();
  let m = misses.get(ip);
  if (m && now - m.at > 3600e3) { misses.delete(ip); m = null; }
  if (m && m.n >= 20) return res.status(429).json({ error: 'Too many wrong passcodes, try again in an hour' });
  if (!same(req.get('x-tt-key') || '', key)) {
    if (!m) { m = { at: now, n: 0 }; misses.set(ip, m); }
    m.n++;
    return res.status(401).json({ error: 'Wrong passcode' });
  }
  next();
});

const row = r => ({
  id: Number(r.id), at: r.at, kind: r.kind, side: r.side,
  length_cm: r.length_cm == null ? null : Number(r.length_cm), reason: r.reason || null, note: r.note || null,
});

const REASONS = ['pulled', 'tape', 'aged', 'other'];

// Checks and normalizes a body; partial for PATCH.
function clean(b, partial) {
  const out = {};
  if (b.at !== undefined || !partial) {
    const t = new Date(b.at);
    if (isNaN(t)) return { error: 'at must be a date' };
    if (t.getTime() > Date.now() + 10 * 60e3) return { error: 'at is in the future' };
    out.at = t.toISOString();
  }
  if (b.kind !== undefined || !partial) {
    if (!['new', 'same'].includes(b.kind)) return { error: 'kind must be new or same' };
    out.kind = b.kind;
  }
  if (b.side !== undefined || !partial) {
    if (!['L', 'R'].includes(b.side)) return { error: 'side must be L or R' };
    out.side = b.side;
  }
  if (b.length_cm !== undefined) {
    if (b.length_cm === null || b.length_cm === '') out.length_cm = null;
    else {
      const n = Number(b.length_cm);
      if (!isFinite(n) || n < 0 || n > 100) return { error: 'length_cm out of range' };
      out.length_cm = Math.round(n * 10) / 10;
    }
  }
  if (b.reason !== undefined) {
    // Several reasons can apply at once (she pulled it out, and it was due anyway). Stored in a fixed order.
    const picked = b.reason === null ? [] : String(Array.isArray(b.reason) ? b.reason.join(',') : b.reason).split(',').map(x => x.trim()).filter(Boolean);
    if (picked.some(x => !REASONS.includes(x))) return { error: 'reason must be pulled, tape, aged or other' };
    out.reason = REASONS.filter(x => picked.includes(x)).join(',') || null;
  }
  if (b.note !== undefined) out.note = b.note ? String(b.note).slice(0, 500) : null;
  return { out };
}

const wrap = fn => async (req, res) => {
  try { await schema(); await fn(req, res); }
  catch (e) { console.error('[tt]', e.message); res.status(500).json({ error: 'Server error' }); }
};

router.param('id', (req, res, next, id) => (/^\d{1,15}$/.test(id) ? next() : res.status(404).json({ error: 'Not found' })));

router.get('/check', (req, res) => res.json({ ok: true }));

// A saved moment: 'graduation' (done with tubes for good) or 'gtube' (done with NG tubes, on to a G-tube).
async function moment(key) {
  const { rows } = await pool.query('SELECT value FROM taratube_meta WHERE key = $1', [key]);
  return rows.length && rows[0].value && rows[0].value.at ? { at: rows[0].value.at } : null;
}
const graduation = () => moment('graduation');

async function settings() {
  const { rows } = await pool.query("SELECT value FROM taratube_meta WHERE key = 'settings'");
  return rows.length ? rows[0].value : {};
}

router.get('/events', wrap(async (req, res) => {
  const [{ rows }, grad, gtube, shown, prefs] = await Promise.all([
    pool.query('SELECT * FROM taratube_events ORDER BY at, id'),
    graduation(),
    moment('gtube'),
    revealed(),
    settings(),
  ]);
  res.json({ events: rows.map(row), graduation: grad, gtube, revealed: shown, settings: prefs });
}));

async function revealed() {
  const { rows } = await pool.query("SELECT value FROM taratube_meta WHERE key = 'revealed'");
  return rows.length ? rows[0].value : {};
}

// The first time a trophy is opened is the one that's kept.
router.post('/reveal', wrap(async (req, res) => {
  const key = String((req.body || {}).key || '');
  if (!/^[a-z0-9-]{1,40}$/.test(key)) return res.status(400).json({ error: 'key must be a trophy id' });
  await pool.query(
    `INSERT INTO taratube_meta (key, value) VALUES ('revealed', jsonb_build_object($1::text, $2::text))
     ON CONFLICT (key) DO UPDATE SET value = jsonb_build_object($1::text, $2::text) || taratube_meta.value, updated_at = now()`,
    [key, new Date().toISOString()]);
  res.json({ revealed: await revealed() });
}));

// Both moments work the same way: the first press is the one that's kept, and it can be cleared.
for (const key of ['graduation', 'gtube']) {
  router.post('/' + key, wrap(async (req, res) => {
    const raw = (req.body || {}).at;
    const t = raw === undefined ? new Date() : new Date(raw);
    if (isNaN(t)) return res.status(400).json({ error: 'at must be a date' });
    if (t.getTime() > Date.now() + 10 * 60e3) return res.status(400).json({ error: 'at is in the future' });
    await pool.query(
      'INSERT INTO taratube_meta (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO NOTHING',
      [key, JSON.stringify({ at: t.toISOString() })]);
    res.json({ [key]: await moment(key) });
  }));
  router.delete('/' + key, wrap(async (req, res) => {
    await pool.query('DELETE FROM taratube_meta WHERE key = $1', [key]);
    res.json({ ok: true });
  }));
}

router.post('/settings', wrap(async (req, res) => {
  const b = req.body || {}, set = {};
  if (b.tube_days !== undefined) {
    if (b.tube_days === null || b.tube_days === '') set.tube_days = null;
    else {
      const n = Number(b.tube_days);
      if (!Number.isInteger(n) || n < 1 || n > 120) return res.status(400).json({ error: 'tube_days must be 1 to 120, or null' });
      set.tube_days = n;
    }
  }
  if (!Object.keys(set).length) return res.status(400).json({ error: 'Nothing to change' });
  await pool.query(
    `INSERT INTO taratube_meta (key, value) VALUES ('settings', jsonb_strip_nulls($1::jsonb))
     ON CONFLICT (key) DO UPDATE SET value = jsonb_strip_nulls(taratube_meta.value || $1::jsonb), updated_at = now()`,
    [JSON.stringify(set)]);
  res.json({ settings: await settings() });
}));

router.post('/events', wrap(async (req, res) => {
  const { out, error } = clean(req.body || {}, false);
  if (error) return res.status(400).json({ error });
  const { rows } = await pool.query(
    'INSERT INTO taratube_events (at, kind, side, reason, length_cm, note) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
    [out.at, out.kind, out.side, out.reason ?? null, out.length_cm ?? null, out.note ?? null]);
  res.status(201).json({ event: row(rows[0]) });
}));

router.patch('/events/:id', wrap(async (req, res) => {
  const { out, error } = clean(req.body || {}, true);
  if (error) return res.status(400).json({ error });
  const keys = Object.keys(out);
  if (!keys.length) return res.status(400).json({ error: 'Nothing to change' });
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  const { rows } = await pool.query(`UPDATE taratube_events SET ${sets} WHERE id = $1 RETURNING *`,
    [req.params.id, ...keys.map(k => out[k])]);
  if (!rows.length) return res.status(404).json({ error: 'Not found' });
  res.json({ event: row(rows[0]) });
}));

router.delete('/events/:id', wrap(async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM taratube_events WHERE id = $1', [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
}));

module.exports = router;
