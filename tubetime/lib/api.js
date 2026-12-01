// Children, sharing and the tube log. Mounted at /api; every route needs a signed-in user,
// and every child-scoped route checks that the user is a member of that child.
const express = require('express');
const config = require('./config');
const { pool } = require('./db');
const S = require('./security');
const { requireUser } = require('./auth');

const router = express.Router();
router.use(express.json({ limit: '20kb' }));
router.use(S.sameOrigin);

const wrap = fn => (req, res, next) => fn(req, res, next).catch(next);
const id = v => (/^\d{1,15}$/.test(String(v)) ? Number(v) : null);

// Public: preview an invite before signing in ("Sam invited you to help track Tara").
router.get('/invites/:token', wrap(async (req, res) => {
  const { rows: [i] } = await pool.query(
    `SELECT c.name AS child, u.name AS inviter, i.used_at, i.expires_at < now() AS expired
       FROM tt_invites i JOIN tt_children c ON c.id = i.child_id JOIN tt_users u ON u.id = i.created_by WHERE i.token_hash = $1`,
    [S.sha256(req.params.token)]);
  if (!i || i.used_at || i.expired) return res.status(404).json({ error: 'This invite link has expired or was already used. Ask for a new one.' });
  res.json({ child: i.child, inviter: i.inviter });
}));

router.use(requireUser);

// Loads req.child and req.role, or answers 404 (not 403, so ids can't be probed).
async function member(req, res, next) {
  const cid = id(req.params.cid);
  if (!cid) return res.status(404).json({ error: 'Not found' });
  const { rows: [m] } = await pool.query(
    'SELECT c.id, c.name, m.role FROM tt_memberships m JOIN tt_children c ON c.id = m.child_id WHERE m.child_id = $1 AND m.user_id = $2', [cid, req.user.id]);
  if (!m) return res.status(404).json({ error: 'Not found' });
  req.child = { id: Number(m.id), name: m.name };
  req.role = m.role;
  next();
}
const owner = (req, res, next) => (req.role === 'owner' ? next() : res.status(403).json({ error: 'Only the child’s owner can do that' }));
const cleanName = n => String(n || '').trim().replace(/\s+/g, ' ').slice(0, 40);

// ---------- children ----------
router.get('/children', wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.id, c.name, m.role, (SELECT count(*) FROM tt_memberships x WHERE x.child_id = c.id)::int AS members
       FROM tt_memberships m JOIN tt_children c ON c.id = m.child_id WHERE m.user_id = $1 ORDER BY m.created_at`, [req.user.id]);
  res.json({ children: rows.map(r => ({ ...r, id: Number(r.id) })) });
}));

router.post('/children', wrap(async (req, res) => {
  const name = cleanName(req.body.name);
  if (!name) return res.status(400).json({ error: 'Enter a name' });
  const { rows: [{ n }] } = await pool.query('SELECT count(*)::int AS n FROM tt_memberships WHERE user_id = $1', [req.user.id]);
  if (n >= 20) return res.status(400).json({ error: 'That’s a lot of kids! Remove one first.' });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const { rows: [child] } = await c.query('INSERT INTO tt_children (name) VALUES ($1) RETURNING id, name', [name]);
    await c.query(`INSERT INTO tt_memberships (child_id, user_id, role) VALUES ($1, $2, 'owner')`, [child.id, req.user.id]);
    await c.query('COMMIT');
    res.status(201).json({ child: { id: Number(child.id), name: child.name, role: 'owner', members: 1 } });
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}));

router.patch('/children/:cid', member, owner, wrap(async (req, res) => {
  const name = cleanName(req.body.name);
  if (!name) return res.status(400).json({ error: 'Enter a name' });
  await pool.query('UPDATE tt_children SET name = $2 WHERE id = $1', [req.child.id, name]);
  res.json({ child: { ...req.child, name } });
}));

router.delete('/children/:cid', member, owner, wrap(async (req, res) => {
  await pool.query('DELETE FROM tt_children WHERE id = $1', [req.child.id]);
  res.json({ ok: true });
}));

// ---------- sharing ----------
router.get('/children/:cid/members', member, wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT u.id, u.name, u.email, m.role FROM tt_memberships m JOIN tt_users u ON u.id = m.user_id WHERE m.child_id = $1 ORDER BY m.created_at`, [req.child.id]);
  res.json({ members: rows.map(r => ({ ...r, id: Number(r.id), you: Number(r.id) === req.user.id })) });
}));

// Owners can remove anyone; anyone can remove themselves. The last owner can't leave.
router.delete('/children/:cid/members/:uid', member, wrap(async (req, res) => {
  const uid = id(req.params.uid);
  if (uid !== req.user.id && req.role !== 'owner') return res.status(403).json({ error: 'Only the owner can remove people' });
  const { rows } = await pool.query('SELECT user_id, role FROM tt_memberships WHERE child_id = $1', [req.child.id]);
  const target = rows.find(r => Number(r.user_id) === uid);
  if (!target) return res.status(404).json({ error: 'Not found' });
  if (target.role === 'owner' && rows.filter(r => r.role === 'owner').length === 1)
    return res.status(400).json({ error: rows.length > 1 ? 'Make someone else an owner first' : 'You’re the only one here. Delete the child instead.' });
  await pool.query('DELETE FROM tt_memberships WHERE child_id = $1 AND user_id = $2', [req.child.id, uid]);
  res.json({ ok: true });
}));

router.patch('/children/:cid/members/:uid', member, owner, wrap(async (req, res) => {
  const uid = id(req.params.uid);
  const role = req.body.role;
  if (!['owner', 'carer'].includes(role)) return res.status(400).json({ error: 'Role must be owner or carer' });
  if (role === 'carer') {
    const { rows: [{ n }] } = await pool.query(`SELECT count(*)::int AS n FROM tt_memberships WHERE child_id = $1 AND role = 'owner' AND user_id <> $2`, [req.child.id, uid]);
    if (!n) return res.status(400).json({ error: 'There has to be at least one owner' });
  }
  const { rowCount } = await pool.query('UPDATE tt_memberships SET role = $3 WHERE child_id = $1 AND user_id = $2', [req.child.id, uid, role]);
  if (!rowCount) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
}));

// Single-use invite link, good for 7 days.
router.post('/children/:cid/invites', member, owner, wrap(async (req, res) => {
  if (S.limited(`invite:${req.user.id}`, 30, 3600e3)) return res.status(429).json({ error: 'Too many invites, try again later' });
  const role = req.body.role === 'owner' ? 'owner' : 'carer';
  const token = S.newToken();
  await pool.query(`INSERT INTO tt_invites (token_hash, child_id, created_by, role, expires_at) VALUES ($1, $2, $3, $4, now() + interval '7 days')`,
    [S.sha256(token), req.child.id, req.user.id, role]);
  res.status(201).json({ url: `${config.APP_URL}/join?token=${token}`, role, expires_in_days: 7 });
}));

router.post('/invites/accept', wrap(async (req, res) => {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const { rows: [i] } = await c.query(
      `UPDATE tt_invites SET used_at = now(), used_by = $2 WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING child_id, role`,
      [S.sha256(String(req.body.token || '')), req.user.id]);
    if (!i) { await c.query('ROLLBACK'); return res.status(404).json({ error: 'This invite link has expired or was already used. Ask for a new one.' }); }
    await c.query(`INSERT INTO tt_memberships (child_id, user_id, role) VALUES ($1, $2, $3)
      ON CONFLICT (child_id, user_id) DO UPDATE SET role = CASE WHEN tt_memberships.role = 'owner' THEN 'owner' ELSE EXCLUDED.role END`,
      [i.child_id, req.user.id, i.role]);
    await c.query('COMMIT');
    res.json({ child_id: Number(i.child_id) });
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}));

// ---------- the log ----------
const row = r => ({
  id: Number(r.id), at: r.at, kind: r.kind, side: r.side,
  length_cm: r.length_cm == null ? null : Number(r.length_cm), note: r.note || null, by: r.by || null,
});

function clean(b, partial) {
  const out = {};
  if (b.at !== undefined || !partial) {
    const t = new Date(b.at);
    if (isNaN(t)) return { error: 'at must be a date' };
    if (t.getTime() > Date.now() + 10 * 60e3) return { error: 'That time is in the future' };
    if (t.getFullYear() < 2000) return { error: 'That date is too far back' };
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
      if (!isFinite(n) || n < 0 || n > 100) return { error: 'Length must be 0–100 cm' };
      out.length_cm = Math.round(n * 10) / 10;
    }
  }
  if (b.note !== undefined) out.note = b.note ? String(b.note).slice(0, 500) : null;
  return { out };
}

const SELECT = `SELECT e.*, u.name AS by FROM tt_events e LEFT JOIN tt_users u ON u.id = e.created_by`;

router.get('/children/:cid/events', member, wrap(async (req, res) => {
  const { rows } = await pool.query(`${SELECT} WHERE e.child_id = $1 ORDER BY e.at, e.id`, [req.child.id]);
  res.json({ events: rows.map(row) });
}));

router.post('/children/:cid/events', member, wrap(async (req, res) => {
  const { out, error } = clean(req.body || {}, false);
  if (error) return res.status(400).json({ error });
  const { rows: [e] } = await pool.query(
    `INSERT INTO tt_events (child_id, at, kind, side, length_cm, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [req.child.id, out.at, out.kind, out.side, out.length_cm ?? null, out.note ?? null, req.user.id]);
  res.status(201).json({ event: row({ ...e, by: req.user.name }) });
}));

router.patch('/children/:cid/events/:eid', member, wrap(async (req, res) => {
  const eid = id(req.params.eid);
  const { out, error } = clean(req.body || {}, true);
  if (error) return res.status(400).json({ error });
  const keys = Object.keys(out); // only ever from the fixed list in clean()
  if (!keys.length) return res.status(400).json({ error: 'Nothing to change' });
  const sets = keys.map((k, i) => `${k} = $${i + 3}`).join(', ');
  const { rows: [e] } = await pool.query(`UPDATE tt_events SET ${sets} WHERE id = $1 AND child_id = $2 RETURNING *`,
    [eid, req.child.id, ...keys.map(k => out[k])]);
  if (!e) return res.status(404).json({ error: 'Not found' });
  res.json({ event: row(e) });
}));

router.delete('/children/:cid/events/:eid', member, wrap(async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM tt_events WHERE id = $1 AND child_id = $2', [id(req.params.eid), req.child.id]);
  if (!rowCount) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
}));

// ---------- export ----------
router.get('/export', wrap(async (req, res) => {
  const { rows: kids } = await pool.query(
    'SELECT c.id, c.name, m.role FROM tt_memberships m JOIN tt_children c ON c.id = m.child_id WHERE m.user_id = $1', [req.user.id]);
  const children = [];
  for (const k of kids) {
    const { rows } = await pool.query(`${SELECT} WHERE e.child_id = $1 ORDER BY e.at, e.id`, [k.id]);
    children.push({ name: k.name, role: k.role, events: rows.map(row) });
  }
  res.set('Content-Disposition', `attachment; filename="${config.APP_NAME.toLowerCase()}-export.json"`);
  res.json({ exported_at: new Date().toISOString(), account: { email: req.user.email, name: req.user.name }, children });
}));

module.exports = router;
