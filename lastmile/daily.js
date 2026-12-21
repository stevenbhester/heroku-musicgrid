// Last Mile's daily puzzle results, for the "How everyone did" page: each player's result for the day
// (solved or not, score, time, tries, route length, undos, badges), and today's numbers for everyone.
//
//   POST /daily                one player's day (see readResult) -> 201 { ok } (or 200 if it changed nothing)
//                              One result per device per day: a later one replaces it, except that a
//                              solve is never replaced by a miss, nor a finished day by one still open.
//                              `open: true` is a day that's been started and isn't over (sent with its first
//                              try): it says the player showed up, and is left out of the day's numbers.
//   GET  /daily/stats?day=YYYY-MM-DD
//                              -> { day, players, solved, scoreAvg, scores, secs, tries, badges }
//                              scores: solvers by score, in tens ({"150": 12} is 150-159)
//                              secs: solvers by time, in 5 s steps up to 300 ("300" is 5 minutes or more)
//                              tries: solvers by tries taken ({"1": n, ... "6": n})
//                              badges: how many solvers earned each badge
//                              Worked out at most once a minute per day.
//
// Streaks (streaks(), for the admin stats page: GET /testers carries them) follow the game's rule: a solved
// day adds one; a day played and not solved keeps the streak where it was; a day with nothing ends it,
// unless a streak freeze covers it. Phones that count their own (build 40 on) send streak, best and freezes
// with each result, and those are believed.
//
// Friends (friends.js) read results back through the store: rowsOf (what a streak is worked out from) and
// results (whole rows, with finishedAt: when a day's result came in, for telling friends about it).
//
// Nothing here says who a player is: `device` is a random id the game made up. No address is kept.
// Kept in Postgres when there's a database, in memory otherwise (tests; a restart forgets them).

const HEX32 = /^[0-9a-f]{32}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const VERSION = /^[\w .()+-]{1,32}$/;
const BADGE = /^[a-z0-9_]{1,24}$/;
const STATS_FOR_MS = 60_000;

class BadResult extends Error {}

function int(body, field, lo, hi) {
  const v = body[field];
  if (!Number.isInteger(v) || v < lo || v > hi) throw new BadResult(`${field} must be a whole number from ${lo} to ${hi}.`);
  return v;
}

// What a day's result may look like. Only these fields go any further.
function readResult(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadResult('Send a JSON object.');
  if (typeof body.device !== 'string' || !HEX32.test(body.device)) throw new BadResult('device must be 32 hex characters.');
  if (typeof body.day !== 'string' || !DAY.test(body.day)) throw new BadResult('day must be YYYY-MM-DD.');
  if (typeof body.version !== 'string' || !VERSION.test(body.version)) throw new BadResult('version is missing or odd.');
  if (typeof body.solved !== 'boolean') throw new BadResult('solved must be true or false.');
  const secs = body.secs;
  if (typeof secs !== 'number' || !Number.isFinite(secs) || secs < 0 || secs > 86400) throw new BadResult('secs is odd.');
  const badges = body.badges === undefined ? [] : body.badges;
  if (!Array.isArray(badges) || badges.length > 24 || badges.some((b) => typeof b !== 'string' || !BADGE.test(b))) {
    throw new BadResult('badges must be a short list of names.');
  }
  if (body.open !== undefined && typeof body.open !== 'boolean') throw new BadResult('open must be true or false.');
  // The phone's own count (optional: builds before 40 don't send them).
  const own = (field, hi) => (body[field] === undefined || body[field] === null ? null : int(body, field, 0, hi));
  return {
    device: body.device,
    day: body.day,
    version: body.version,
    solved: body.solved,
    open: body.open === true && !body.solved,
    streak: own('streak', 100000),
    best: own('best', 100000),
    freezes: own('freezes', 20),
    score: int(body, 'score', 0, 10000),
    secs: Math.round(secs * 10) / 10,
    tries: int(body, 'tries', 1, 20),
    tiles: int(body, 'tiles', 0, 10000),
    undos: int(body, 'undos', 0, 10000),
    badges: [...new Set(badges)],
  };
}

// Today's numbers from its rows.
function summarize(day, rows) {
  const out = { day, players: rows.length, solved: 0, scoreAvg: 0, scores: {}, secs: {}, tries: {}, badges: {} };
  let total = 0;
  rows = rows.filter((r) => !r.open); // (started, not over: not one of the day's players yet)
  out.players = rows.length;
  for (const r of rows) {
    if (!r.solved) continue;
    out.solved += 1;
    total += r.score;
    const s = String(Math.floor(r.score / 10) * 10);
    out.scores[s] = (out.scores[s] || 0) + 1;
    const t = String(Math.min(300, Math.floor(r.secs / 5) * 5));
    out.secs[t] = (out.secs[t] || 0) + 1;
    const n = String(Math.min(6, r.tries));
    out.tries[n] = (out.tries[n] || 0) + 1;
    for (const b of r.badges) out.badges[b] = (out.badges[b] || 0) + 1;
  }
  out.scoreAvg = out.solved ? Math.round(total / out.solved) : 0;
  return out;
}

const DAY_MS = 86_400_000;
const dayNumber = (day) => Math.round(Date.parse(`${day}T00:00:00Z`) / DAY_MS);
const dayName = (n) => new Date(n * DAY_MS).toISOString().slice(0, 10);

// One phone's streak from its rows (any order), as of `today` (YYYY-MM-DD, the server's day):
// { streak, best, freezes, played, solved, last, today, week }.
//   today: how its latest day stands, if that's today or yesterday here ('solved', 'missed', 'playing'),
//          else '' (not played yet, or away). A phone's day can run up to a day behind the server's, so a
//          day isn't counted as missed until the one after it is over here too.
//   week:  the seven days to today, oldest first: 's' solved, 'x' played and not solved, 'p' still playing,
//          'f' a freeze covered it, '-' nothing.
function streakOf(rows, today) {
  const byDay = new Map(rows.map((r) => [dayNumber(r.day), r]));
  const days = [...byDay.keys()].sort((a, b) => a - b);
  const now = dayNumber(today);
  const frozen = new Set();
  let streak = 0;
  let best = 0;
  let freezes = 0;
  let solved = 0;
  // Days gone by with nothing on them, from `from` to `to`: freezes cover them if there are enough for all.
  const gap = (from, to) => {
    const n = to - from + 1;
    if (n <= 0) return;
    if (streak > 0 && freezes >= n) {
      freezes -= n;
      for (let d = from; d <= to; d += 1) frozen.add(d);
    } else {
      streak = 0;
    }
  };
  let prev = null;
  for (const d of days) {
    const r = byDay.get(d);
    if (prev !== null) gap(prev + 1, d - 1);
    if (r.solved) {
      solved += 1;
      streak += 1;
    }
    // The phone's own count, when it sent one, on any day it played: it knows days this server never saw
    // (a friend who joined mid-streak), and a day played and not solved keeps the streak it had.
    if (Number.isInteger(r.streak)) streak = r.streak;
    if (Number.isInteger(r.freezes)) freezes = r.freezes;
    best = Math.max(best, streak, Number.isInteger(r.best) ? r.best : 0);
    prev = d;
  }
  if (prev !== null) gap(prev + 1, now - 2);
  const last = prev === null ? null : byDay.get(prev);
  const state = (r) => (r.solved ? 'solved' : r.open ? 'playing' : 'missed');
  const week = [];
  for (let d = now - 6; d <= now; d += 1) {
    const r = byDay.get(d);
    week.push(r ? { solved: 's', playing: 'p', missed: 'x' }[state(r)] : frozen.has(d) ? 'f' : '-');
  }
  return {
    streak,
    best,
    freezes,
    played: days.length,
    solved,
    last: last ? last.day : '',
    today: last && prev >= now - 1 ? state(last) : '',
    week: week.join(''),
  };
}

// Every phone's streak: { device: streakOf }.
function streaks(rows, today) {
  const by = new Map();
  for (const r of rows) {
    if (!by.has(r.device)) by.set(r.device, []);
    by.get(r.device).push(r);
  }
  const out = {};
  for (const [device, list] of by) out[device] = streakOf(list, today);
  return out;
}

// When a day's result came in (ms), for telling friends: set when a day is first over, and again if a miss
// becomes a solve. The same result sent twice keeps its first time, so it's news once. Null while it's open.
function finishedAt(had, r, at) {
  if (r.open) return null;
  if (had && !had.open && had.solved === r.solved) return had.finishedAt ?? null;
  return at;
}

function createMemoryStore() {
  const rows = new Map();
  return {
    kind: 'memory',
    async ready() {},
    async put(r, at = Date.now()) {
      const key = `${r.device}|${r.day}`;
      const had = rows.get(key);
      if (had && had.solved && !r.solved) return false;
      if (had && !had.open && r.open) return false;
      rows.set(key, { ...r, finishedAt: finishedAt(had, r, at) });
      return true;
    },
    async day(day) {
      return [...rows.values()].filter((r) => r.day === day);
    },
    async all() {
      return [...rows.values()];
    },
    async rowsOf(devices) {
      const want = new Set(devices);
      return [...rows.values()].filter((r) => want.has(r.device));
    },
    async results(devices, fromDay, toDay) {
      const want = new Set(devices);
      return [...rows.values()].filter((r) => want.has(r.device) && r.day >= fromDay && r.day <= toDay).map((r) => ({ ...r }));
    },
  };
}

function createPgStore({ pool, url }) {
  if (!pool) {
    const { Pool } = require('pg'); // eslint-disable-line global-require
    pool = new Pool({
      connectionString: url,
      max: 2, // it shares the database with MusicGrid's own pool
      ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
    });
    pool.on('error', (err) => console.error(`[lm daily] Idle database connection: ${err.message}`));
  }
  let made = null;
  return {
    kind: 'postgres',
    pool, // (friends.js keeps its tables through the same few connections)
    ready() {
      made = made || (async () => {
        await pool.query(`CREATE TABLE IF NOT EXISTS lm_daily_results (
          device TEXT NOT NULL, day TEXT NOT NULL, version TEXT NOT NULL, solved BOOLEAN NOT NULL,
          score INTEGER NOT NULL DEFAULT 0, secs REAL NOT NULL DEFAULT 0, tries SMALLINT NOT NULL DEFAULT 1,
          tiles INTEGER NOT NULL DEFAULT 0, undos INTEGER NOT NULL DEFAULT 0, badges JSONB NOT NULL DEFAULT '[]',
          received_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (device, day))`);
        await pool.query('CREATE INDEX IF NOT EXISTS lm_daily_results_day ON lm_daily_results (day)');
        // (Added with streaks: a day still open, and the phone's own streak, best and freezes.)
        await pool.query(`ALTER TABLE lm_daily_results ADD COLUMN IF NOT EXISTS open BOOLEAN NOT NULL DEFAULT false,
          ADD COLUMN IF NOT EXISTS streak INTEGER, ADD COLUMN IF NOT EXISTS best INTEGER, ADD COLUMN IF NOT EXISTS freezes SMALLINT`);
        // (Added with friends: when the day's result came in, ms since 1970: see finishedAt. received_at won't
        // do: it moves every time a phone sends the same result again. Rows from before this have none, and
        // are never told to friends.)
        await pool.query('ALTER TABLE lm_daily_results ADD COLUMN IF NOT EXISTS finished_at BIGINT');
      })().catch((err) => { made = null; throw err; });
      return made;
    },
    async put(r, at = Date.now()) {
      const res = await pool.query(
        `INSERT INTO lm_daily_results (device, day, version, solved, score, secs, tries, tiles, undos, badges, open, streak, best, freezes, finished_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (device, day) DO UPDATE SET version = EXCLUDED.version, solved = EXCLUDED.solved,
           score = EXCLUDED.score, secs = EXCLUDED.secs, tries = EXCLUDED.tries, tiles = EXCLUDED.tiles,
           undos = EXCLUDED.undos, badges = EXCLUDED.badges, open = EXCLUDED.open, streak = EXCLUDED.streak,
           best = EXCLUDED.best, freezes = EXCLUDED.freezes, received_at = now(),
           finished_at = CASE WHEN EXCLUDED.open THEN NULL
             WHEN NOT lm_daily_results.open AND lm_daily_results.solved = EXCLUDED.solved THEN lm_daily_results.finished_at
             ELSE EXCLUDED.finished_at END
         WHERE (NOT lm_daily_results.solved OR EXCLUDED.solved) AND (lm_daily_results.open OR NOT EXCLUDED.open)`,
        [r.device, r.day, r.version, r.solved, r.score, r.secs, r.tries, r.tiles, r.undos, JSON.stringify(r.badges),
          r.open, r.streak, r.best, r.freezes, r.open ? null : at]);
      return res.rowCount === 1;
    },
    async day(day) {
      const res = await pool.query(
        'SELECT solved, open, score, secs, tries, badges FROM lm_daily_results WHERE day = $1', [day]);
      return res.rows;
    },
    async all() {
      const res = await pool.query('SELECT device, day, solved, open, streak, best, freezes FROM lm_daily_results');
      return res.rows;
    },
    async rowsOf(devices) {
      const res = await pool.query(
        'SELECT device, day, solved, open, streak, best, freezes FROM lm_daily_results WHERE device = ANY($1)', [devices]);
      return res.rows;
    },
    async results(devices, fromDay, toDay) {
      const res = await pool.query(
        `SELECT device, day, solved, open, score, secs, tries, badges, finished_at FROM lm_daily_results
         WHERE device = ANY($1) AND day >= $2 AND day <= $3`, [devices, fromDay, toDay]);
      // (BIGINT comes back as text.)
      return res.rows.map(({ finished_at: at, ...r }) => ({ ...r, finishedAt: at === null ? null : Number(at) }));
    },
  };
}

function createDaily({ store, now = () => Date.now() }) {
  const cache = new Map(); // day -> { at, body }
  return {
    async add(body) {
      const r = readResult(body);
      await store.ready();
      // (Today's numbers stay cached for up to a minute; the game shows the player's own result itself.)
      const changed = await store.put(r, now());
      return { status: changed ? 201 : 200, body: { ok: true } };
    },
    async stats(query) {
      const day = String(query.day || '');
      if (!DAY.test(day)) throw new BadResult('day must be YYYY-MM-DD.');
      const hit = cache.get(day);
      if (hit && now() - hit.at < STATS_FOR_MS) return { status: 200, body: hit.body };
      await store.ready();
      const body = summarize(day, await store.day(day));
      cache.set(day, { at: now(), body });
      return { status: 200, body };
    },
    // Every phone's streak as of today ({ device: {...} }: streaks), for the admin stats page.
    async everyone() {
      await store.ready();
      return streaks(await store.all(), new Date(now()).toISOString().slice(0, 10));
    },
  };
}

module.exports = { createDaily, createMemoryStore, createPgStore, readResult, summarize, streakOf, streaks, dayNumber, dayName, BadResult };
