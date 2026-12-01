// One-off: copy the original TaraTube log (taratube_events, same database) into a child in
// TubeTime. Safe to re-run: it skips entries already copied (same time and kind).
//
//   heroku run -a music-grid-io node tubetime/scripts/import-taratube.js you@example.com Tara
//
// The account must already exist (sign up first). The child is created if it doesn't exist.
const { Pool } = require('pg');

const [email, childName = 'Tara'] = process.argv.slice(2);
const SOURCE = process.env.SOURCE_DATABASE_URL || process.env.DATABASE_URL;
if (!email || !SOURCE || !process.env.DATABASE_URL) {
  console.error('Usage: node tubetime/scripts/import-taratube.js <email> [child name]');
  process.exit(1);
}
const ssl = url => (/@(localhost|127\.0\.0\.1)[:/]/.test(url) ? false : { rejectUnauthorized: false });
const src = new Pool({ connectionString: SOURCE, ssl: ssl(SOURCE) });
const dst = new Pool({ connectionString: process.env.DATABASE_URL, ssl: ssl(process.env.DATABASE_URL) });

(async () => {
  const { rows: [user] } = await dst.query('SELECT id FROM tt_users WHERE email = $1', [email.toLowerCase()]);
  if (!user) throw new Error(`No account for ${email}. Sign up in the app first.`);
  let { rows: [child] } = await dst.query(
    `SELECT c.id FROM tt_children c JOIN tt_memberships m ON m.child_id = c.id WHERE m.user_id = $1 AND c.name = $2`, [user.id, childName]);
  if (!child) {
    ({ rows: [child] } = await dst.query('INSERT INTO tt_children (name) VALUES ($1) RETURNING id', [childName]));
    await dst.query(`INSERT INTO tt_memberships (child_id, user_id, role) VALUES ($1, $2, 'owner')`, [child.id, user.id]);
  }
  const { rows } = await src.query('SELECT at, kind, side, length_cm, note FROM taratube_events ORDER BY at, id');
  let added = 0;
  for (const e of rows) {
    const r = await dst.query(
      `INSERT INTO tt_events (child_id, at, kind, side, length_cm, note, created_by)
       SELECT $1, $2, $3, $4, $5, $6, $7 WHERE NOT EXISTS (SELECT 1 FROM tt_events WHERE child_id = $1 AND at = $2 AND kind = $3)`,
      [child.id, e.at, e.kind, e.side, e.length_cm, e.note, user.id]);
    added += r.rowCount;
  }
  console.log(`Copied ${added} of ${rows.length} entries into "${childName}" (child ${child.id}).`);
})().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => { src.end(); dst.end(); });
