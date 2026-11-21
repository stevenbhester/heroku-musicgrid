// What Robggle remembers between games, for "game on!" invites:
//   - which devices have played together (rg_played), and
//   - where to send each device's push notifications (rg_devices).
// A device is known by its "pid": a long random id the page keeps in the phone's storage. Nobody else is
// ever shown a pid. Production uses the MusicGrid Postgres database (DATABASE_URL); with no database
// (local dev) it all lives in memory and is gone on restart.
const MAX_PAST = 40;

function memoryStore() {
  const devices = new Map(); // pid -> { token, env }
  const played = new Map();  // a -> Map(b -> { name, games, lastAt })
  return {
    kind: 'memory',
    async saveDevice(pid, token, env) {
      for (const [p, d] of devices) if (d.token === token && p !== pid) devices.delete(p);
      devices.set(pid, { token, env });
    },
    async dropToken(token) { for (const [p, d] of devices) if (d.token === token) devices.delete(p); },
    // rows: [{ a, b, name }] meaning "a played with b, who was called name".
    async recordPairs(rows) {
      const now = Date.now();
      for (const { a, b, name } of rows) {
        if (!played.has(a)) played.set(a, new Map());
        const row = played.get(a).get(b) || { games: 0 };
        played.get(a).set(b, { name, games: row.games + 1, lastAt: now });
      }
    },
    async pastPlayers(pid) {
      return [...(played.get(pid) || new Map())]
        .map(([b, x]) => ({ pid: b, name: x.name, games: x.games, lastAt: x.lastAt, token: (devices.get(b) || {}).token || null, env: (devices.get(b) || {}).env || null }))
        .sort((x, y) => y.lastAt - x.lastAt).slice(0, MAX_PAST);
    },
  };
}

function pgStore(url) {
  const { Pool } = require('pg'); // eslint-disable-line global-require
  const pool = new Pool({
    connectionString: url,
    max: 2, // it shares the database with MusicGrid's own pool
    ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
  });
  pool.on('error', err => console.error(`[robggle store] Idle database connection: ${err.message}`));
  let made = null;
  const ready = () => {
    if (!made) {
      made = (async () => {
        await pool.query(`CREATE TABLE IF NOT EXISTS rg_devices (
          pid TEXT PRIMARY KEY, token TEXT NOT NULL, env TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
        await pool.query(`CREATE TABLE IF NOT EXISTS rg_played (
          a TEXT NOT NULL, b TEXT NOT NULL, name TEXT NOT NULL, games INTEGER NOT NULL DEFAULT 1,
          last_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (a, b))`);
      })().catch(err => { made = null; throw err; });
    }
    return made;
  };
  return {
    kind: 'postgres',
    async saveDevice(pid, token, env) {
      await ready();
      // One phone, one pid: a token that turns up under a new pid (a reinstall) leaves the old one.
      await pool.query('DELETE FROM rg_devices WHERE token = $1 AND pid <> $2', [token, pid]);
      await pool.query(
        `INSERT INTO rg_devices (pid, token, env) VALUES ($1, $2, $3)
         ON CONFLICT (pid) DO UPDATE SET token = EXCLUDED.token, env = EXCLUDED.env, updated_at = now()`, [pid, token, env]);
    },
    async dropToken(token) { await ready(); await pool.query('DELETE FROM rg_devices WHERE token = $1', [token]); },
    async recordPairs(rows) {
      if (!rows.length) return;
      await ready();
      const a = rows.map(r => r.a), b = rows.map(r => r.b), names = rows.map(r => r.name);
      await pool.query(
        `INSERT INTO rg_played (a, b, name) SELECT * FROM unnest($1::text[], $2::text[], $3::text[])
         ON CONFLICT (a, b) DO UPDATE SET name = EXCLUDED.name, games = rg_played.games + 1, last_at = now()`, [a, b, names]);
    },
    async pastPlayers(pid) {
      await ready();
      const res = await pool.query(
        `SELECT p.b AS pid, p.name, p.games, p.last_at, d.token, d.env
         FROM rg_played p LEFT JOIN rg_devices d ON d.pid = p.b
         WHERE p.a = $1 ORDER BY p.last_at DESC LIMIT ${MAX_PAST}`, [pid]);
      return res.rows.map(r => ({ pid: r.pid, name: r.name, games: r.games, lastAt: new Date(r.last_at).getTime(), token: r.token || null, env: r.env || null }));
    },
  };
}

let store = null;
function getStore() {
  if (!store) store = process.env.DATABASE_URL ? pgStore(process.env.DATABASE_URL) : memoryStore();
  return store;
}

module.exports = { getStore, memoryStore };
