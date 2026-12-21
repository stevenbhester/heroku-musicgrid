// Last Mile's friends: a friend code each, a board of how your friends did on a day's puzzle, a recording of
// each one's run to watch once you've had your own go, reactions to leave on them, and a bell of what's new.
//
// Every route is a POST with a JSON body, so a phone's secret `device` id never sits in a URL. And no device
// id ever goes out: other players are only ever named by their friend code.
//
//   POST /friends/me        { device, name?, world? }      -> { code, name, world, friends }
//                           Makes the player the first time; after that it changes the name or world given.
//   POST /friends/add       { device, code }               -> { ok, friend: { code, name } }
//                           Friends both ways at once. Adding the same one again changes nothing.
//   POST /friends/remove    { device, code }               -> { ok }   (both ways)
//   POST /friends/notify    { device, code, mode }         -> { ok, mode }
//                           What the bell tells you about that friend: 'all', 'big' or 'none'.
//   POST /friends/board     { device, day }                -> { day, me: { code, name }, unlocked, rows }
//                           You and every friend on that day (see boardRow), best first.
//   POST /friends/run       { device, code, day }          -> the recording, the result and the reactions
//                           403 { locked: true } until you've finished that day yourself: no spoilers.
//                           404 { none: true } when they have no recording for it.
//   POST /friends/run/save  { device, day, run }           -> { ok }
//                           { ok: false, reason: 'no profile' } for a phone that has never asked for a code.
//   POST /friends/react     { device, code, day, kind }    -> { ok, reactions }   (kind '' takes yours back)
//   POST /friends/bell      { device, since? }             -> { now, items }   newest first, 50 at most
//
// Errors are { error } with 400 (bad input), 403 (not allowed) or 404 (no such code, nothing there).
// Times (`at`, `now`, `since`) are milliseconds since 1970 everywhere.
//
// Results and streaks come from the daily results (daily.js): nothing about a day's result is kept twice.
// Kept in Postgres when there's a database, in memory otherwise (tests; a restart forgets them).

const crypto = require('crypto');
const daily = require('./daily');
const { oneLine } = require('../frontiers/text');

const HEX32 = /^[0-9a-f]{32}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
// No I, L, O, 0 or 1: a code gets read out loud and typed in by hand.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE = new RegExp(`^[${ALPHABET}]{6}$`);
const WORLD_ID = /^[a-z0-9_]{1,24}$/;
const KIND = /^[a-z_]{1,24}$/;
const MODES = ['all', 'big', 'none'];
const LIMITS = { friends: 60, name: 16, worldIds: 40, worldBytes: 2048, runBytes: 65536, bell: 50, bellDays: 3 };

// Anything a route turns down: 400 unless it says otherwise, with whatever else the game needs to tell which
// refusal it was ({ locked: true }, { none: true }).
class BadFriend extends Error {
  constructor(message, status = 400, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function deviceOf(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadFriend('Send a JSON object.');
  if (typeof body.device !== 'string' || !HEX32.test(body.device)) throw new BadFriend('device must be 32 hex characters.');
  return body.device;
}

function dayOf(body) {
  if (typeof body.day !== 'string' || !DAY.test(body.day)) throw new BadFriend('day must be YYYY-MM-DD.');
  return body.day;
}

// A code as typed: any case, with spaces or dashes ("abc-234").
function readCode(v) {
  const code = typeof v === 'string' ? v.replace(/[\s-]/g, '').toUpperCase() : '';
  if (!CODE.test(code)) throw new BadFriend('code must be 6 letters and digits.');
  return code;
}

function newCode() {
  let code = '';
  for (let i = 0; i < 6; i += 1) code += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return code;
}

const defaultName = (code) => `Driver ${code.slice(0, 3)}`;

// A name as it's kept: one line, nothing that doesn't show, 16 characters at most. '' when nothing is left.
function cleanName(v) {
  if (typeof v !== 'string') throw new BadFriend('name must be text.');
  return [...oneLine(v)].slice(0, LIMITS.name).join('').trim();
}

const emptyWorld = () => ({ own: [], on: [], streak: 0 });

// A player's world as it's kept: { own, on, streak } and nothing else. Whatever doesn't fit is dropped rather
// than refused, so a newer game with something this doesn't know yet still gets the rest through.
function cleanWorld(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new BadFriend('world must be an object.');
  const ids = (list) => (Array.isArray(list)
    ? [...new Set(list.filter((id) => typeof id === 'string' && WORLD_ID.test(id)))].slice(0, LIMITS.worldIds)
    : []);
  const world = {
    own: ids(v.own),
    on: ids(v.on),
    streak: Number.isInteger(v.streak) && v.streak > 0 ? Math.min(v.streak, 100000) : 0,
  };
  // (Two full lists of the longest ids come to a little over 2 KB: the ends go.)
  while (Buffer.byteLength(JSON.stringify(world)) > LIMITS.worldBytes) (world.own.length >= world.on.length ? world.own : world.on).pop();
  return world;
}

function createMemoryStore() {
  const players = new Map(); // device -> { device, code, name, world, updatedAt }
  const links = new Map(); // `${device}|${friend}` -> { device, friend, notify, createdAt, adder }
  const runs = new Map(); // `${device}|${day}` -> { device, day, run, savedAt }
  const reactions = new Map(); // `${from}|${to}|${day}` -> { from, to, day, kind, at }
  const copy = (p) => (p ? { ...p, world: JSON.parse(JSON.stringify(p.world)) } : null);
  return {
    kind: 'memory',
    async ready() {},
    async player(device) {
      return copy(players.get(device));
    },
    async playerByCode(code) {
      return copy([...players.values()].find((p) => p.code === code));
    },
    async players(devices) {
      return devices.map((d) => copy(players.get(d))).filter(Boolean);
    },
    // False when the device has a player already, or the code is somebody's.
    async addPlayer(p) {
      if (players.has(p.device) || [...players.values()].some((q) => q.code === p.code)) return false;
      players.set(p.device, copy(p));
      return true;
    },
    // (A name or world left undefined stays as it was.)
    async setPlayer(device, { name, world }, at) {
      const p = players.get(device);
      if (!p) return;
      if (name !== undefined) p.name = name;
      if (world !== undefined) p.world = JSON.parse(JSON.stringify(world));
      p.updatedAt = at;
    },
    async friendsOf(device) {
      return [...links.values()].filter((l) => l.device === device).map((l) => ({ ...l }));
    },
    // Both ways at once; `adder` is on the row of whoever typed the code in.
    async link(a, b, at) {
      if (!links.has(`${a}|${b}`)) links.set(`${a}|${b}`, { device: a, friend: b, notify: 'all', createdAt: at, adder: true });
      if (!links.has(`${b}|${a}`)) links.set(`${b}|${a}`, { device: b, friend: a, notify: 'all', createdAt: at, adder: false });
    },
    // Both ways, and what they'd left on each other's runs goes with it.
    async unlink(a, b) {
      links.delete(`${a}|${b}`);
      links.delete(`${b}|${a}`);
      for (const [key, r] of reactions) if ((r.from === a && r.to === b) || (r.from === b && r.to === a)) reactions.delete(key);
    },
    async setNotify(device, friend, mode) {
      const l = links.get(`${device}|${friend}`);
      if (!l) return false;
      l.notify = mode;
      return true;
    },
    // (`run` is the recording as JSON text.)
    async saveRun(device, day, run, at) {
      runs.set(`${device}|${day}`, { device, day, run, savedAt: at });
    },
    async run(device, day) {
      const r = runs.get(`${device}|${day}`);
      return r ? { run: r.run, savedAt: r.savedAt } : null;
    },
    // Which of these devices have a recording for the day.
    async runsOn(devices, day) {
      return devices.filter((d) => runs.has(`${d}|${day}`));
    },
    async react(from, to, day, kind, at) {
      reactions.set(`${from}|${to}|${day}`, { from, to, day, kind, at });
    },
    async unreact(from, to, day) {
      reactions.delete(`${from}|${to}|${day}`);
    },
    async reactionsOn(to, day) {
      return [...reactions.values()].filter((r) => r.to === to && r.day === day).map((r) => ({ ...r }));
    },
    // { device: how many } for the day; devices with none are left out.
    async reactionCounts(devices, day) {
      const want = new Set(devices);
      const out = {};
      for (const r of reactions.values()) if (r.day === day && want.has(r.to)) out[r.to] = (out[r.to] || 0) + 1;
      return out;
    },
    // Reactions left for this device after `since`, newest first.
    async reactionsTo(to, since, limit) {
      return [...reactions.values()].filter((r) => r.to === to && r.at > since).sort((a, b) => b.at - a.at).slice(0, limit).map((r) => ({ ...r }));
    },
  };
}

// Times are kept as BIGINT milliseconds, the same numbers the game sends as `since`, so "after" means exactly
// the same thing here as in the memory store. (BIGINT comes back as text: hence the Number()s.)
function createPgStore({ pool, url }) {
  if (!pool) {
    const { Pool } = require('pg'); // eslint-disable-line global-require
    pool = new Pool({
      connectionString: url,
      max: 2, // it shares the database with MusicGrid's own pool
      ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
    });
    pool.on('error', (err) => console.error(`[lm friends] Idle database connection: ${err.message}`));
  }
  const player = (r) => ({ device: r.device, code: r.code, name: r.name, world: r.world, updatedAt: Number(r.updated_at) });
  const reaction = (r) => ({ from: r.from_device, to: r.to_device, day: r.day, kind: r.kind, at: Number(r.at) });
  let made = null;
  return {
    kind: 'postgres',
    ready() {
      made = made || (async () => {
        await pool.query(`CREATE TABLE IF NOT EXISTS lm_players (
          device TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
          world JSONB NOT NULL DEFAULT '{}', updated_at BIGINT NOT NULL)`);
        await pool.query(`CREATE TABLE IF NOT EXISTS lm_friends (
          device TEXT NOT NULL, friend_device TEXT NOT NULL, notify TEXT NOT NULL DEFAULT 'all',
          created_at BIGINT NOT NULL, adder BOOLEAN NOT NULL DEFAULT false, PRIMARY KEY (device, friend_device))`);
        // (The recording is kept as the JSON text it came as: nothing here ever looks inside one.)
        await pool.query(`CREATE TABLE IF NOT EXISTS lm_runs (
          device TEXT NOT NULL, day TEXT NOT NULL, run TEXT NOT NULL, saved_at BIGINT NOT NULL, PRIMARY KEY (device, day))`);
        await pool.query(`CREATE TABLE IF NOT EXISTS lm_reactions (
          from_device TEXT NOT NULL, to_device TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, at BIGINT NOT NULL,
          PRIMARY KEY (from_device, to_device, day))`);
        await pool.query('CREATE INDEX IF NOT EXISTS lm_reactions_to ON lm_reactions (to_device, day)');
      })().catch((err) => { made = null; throw err; });
      return made;
    },
    async player(device) {
      const res = await pool.query('SELECT device, code, name, world, updated_at FROM lm_players WHERE device = $1', [device]);
      return res.rows.length ? player(res.rows[0]) : null;
    },
    async playerByCode(code) {
      const res = await pool.query('SELECT device, code, name, world, updated_at FROM lm_players WHERE code = $1', [code]);
      return res.rows.length ? player(res.rows[0]) : null;
    },
    async players(devices) {
      const res = await pool.query('SELECT device, code, name, world, updated_at FROM lm_players WHERE device = ANY($1)', [devices]);
      return res.rows.map(player);
    },
    async addPlayer(p) {
      const res = await pool.query(
        'INSERT INTO lm_players (device, code, name, world, updated_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING',
        [p.device, p.code, p.name, JSON.stringify(p.world), p.updatedAt]);
      return res.rowCount === 1;
    },
    async setPlayer(device, { name, world }, at) {
      await pool.query(
        'UPDATE lm_players SET name = COALESCE($2, name), world = COALESCE($3::jsonb, world), updated_at = $4 WHERE device = $1',
        [device, name === undefined ? null : name, world === undefined ? null : JSON.stringify(world), at]);
    },
    async friendsOf(device) {
      const res = await pool.query('SELECT friend_device, notify, created_at, adder FROM lm_friends WHERE device = $1', [device]);
      return res.rows.map((r) => ({ device, friend: r.friend_device, notify: r.notify, createdAt: Number(r.created_at), adder: r.adder }));
    },
    async link(a, b, at) {
      await pool.query(
        `INSERT INTO lm_friends (device, friend_device, notify, created_at, adder)
         VALUES ($1, $2, 'all', $3, true), ($2, $1, 'all', $3, false) ON CONFLICT DO NOTHING`, [a, b, at]);
    },
    async unlink(a, b) {
      await pool.query(
        'DELETE FROM lm_friends WHERE (device = $1 AND friend_device = $2) OR (device = $2 AND friend_device = $1)', [a, b]);
      await pool.query(
        'DELETE FROM lm_reactions WHERE (from_device = $1 AND to_device = $2) OR (from_device = $2 AND to_device = $1)', [a, b]);
    },
    async setNotify(device, friend, mode) {
      const res = await pool.query('UPDATE lm_friends SET notify = $3 WHERE device = $1 AND friend_device = $2', [device, friend, mode]);
      return res.rowCount === 1;
    },
    async saveRun(device, day, run, at) {
      await pool.query(
        `INSERT INTO lm_runs (device, day, run, saved_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (device, day) DO UPDATE SET run = EXCLUDED.run, saved_at = EXCLUDED.saved_at`, [device, day, run, at]);
    },
    async run(device, day) {
      const res = await pool.query('SELECT run, saved_at FROM lm_runs WHERE device = $1 AND day = $2', [device, day]);
      return res.rows.length ? { run: res.rows[0].run, savedAt: Number(res.rows[0].saved_at) } : null;
    },
    async runsOn(devices, day) {
      const res = await pool.query('SELECT device FROM lm_runs WHERE device = ANY($1) AND day = $2', [devices, day]);
      return res.rows.map((r) => r.device);
    },
    async react(from, to, day, kind, at) {
      await pool.query(
        `INSERT INTO lm_reactions (from_device, to_device, day, kind, at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (from_device, to_device, day) DO UPDATE SET kind = EXCLUDED.kind, at = EXCLUDED.at`, [from, to, day, kind, at]);
    },
    async unreact(from, to, day) {
      await pool.query('DELETE FROM lm_reactions WHERE from_device = $1 AND to_device = $2 AND day = $3', [from, to, day]);
    },
    async reactionsOn(to, day) {
      const res = await pool.query('SELECT from_device, to_device, day, kind, at FROM lm_reactions WHERE to_device = $1 AND day = $2', [to, day]);
      return res.rows.map(reaction);
    },
    async reactionCounts(devices, day) {
      const res = await pool.query(
        'SELECT to_device, count(*)::int AS n FROM lm_reactions WHERE to_device = ANY($1) AND day = $2 GROUP BY to_device', [devices, day]);
      return Object.fromEntries(res.rows.map((r) => [r.to_device, r.n]));
    },
    async reactionsTo(to, since, limit) {
      const res = await pool.query(
        'SELECT from_device, to_device, day, kind, at FROM lm_reactions WHERE to_device = $1 AND at > $2 ORDER BY at DESC LIMIT $3',
        [to, Math.floor(since), limit]);
      return res.rows.map(reaction);
    },
  };
}

const stateOf = (r) => (!r ? 'none' : r.solved ? 'solved' : r.open ? 'open' : 'missed');
const STATE_ORDER = { solved: 0, missed: 1, open: 2, none: 3 };

// `store` is one of the two above; `dailyStore` is the daily results' store (daily.js), read and never written.
// `code` makes up a friend code (tests hand in their own, to see a taken one tried again).
function createFriends({ store, dailyStore, now = () => Date.now(), code = newCode }) {
  const ready = async () => {
    await store.ready();
    await dailyStore.ready();
  };
  // The server's day, as the stats page's streaks use it (daily.js, everyone).
  const today = () => new Date(now()).toISOString().slice(0, 10);

  // The device's player, made now if this is the first that's been heard of it. A code somebody already has
  // is thrown away and another tried.
  async function ensure(device) {
    let p = await store.player(device);
    for (let tries = 0; !p && tries < 20; tries += 1) {
      const c = code();
      await store.addPlayer({ device, code: c, name: defaultName(c), world: emptyWorld(), updatedAt: now() });
      p = await store.player(device); // (ours, or the one a second request for the same phone just made)
    }
    if (!p) throw new Error('Couldn\'t find a free friend code.');
    return p;
  }

  async function byCode(body) {
    const them = await store.playerByCode(readCode(body.code));
    if (!them) throw new BadFriend('No driver has that code.', 404);
    return them;
  }

  // The caller's side of the friendship with `them`, or a 403.
  async function linkTo(device, them) {
    const link = (await store.friendsOf(device)).find((l) => l.friend === them.device);
    if (!link) throw new BadFriend('You aren\'t friends with that driver.', 403);
    return link;
  }

  const resultsOn = async (devices, day) => new Map((await dailyStore.results(devices, day, day)).map((r) => [r.device, r]));
  const streaksOf = async (devices) => daily.streaks(await dailyStore.rowsOf(devices), today());
  const byDevice = async (devices) => new Map((await store.players(devices)).map((p) => [p.device, p]));

  // No spoilers: a friend's run, and reacting to it, wait until the caller's own day is over (solved or out of tries).
  async function mustHaveFinished(device, day) {
    const mine = (await resultsOn([device], day)).get(device);
    if (!mine || mine.open) throw new BadFriend('Finish that day\'s puzzle first.', 403, { locked: true });
  }

  // The reactions on a player's day, oldest first, as `viewer` sees them.
  async function reactionsOn(viewer, to, day) {
    const rows = (await store.reactionsOn(to, day)).sort((a, b) => a.at - b.at);
    const who = await byDevice(rows.map((r) => r.from));
    return rows.filter((r) => who.has(r.from)).map((r) => ({
      code: who.get(r.from).code, name: who.get(r.from).name, kind: r.kind, at: r.at, mine: r.from === viewer,
    }));
  }

  // What a day's result says, for the board and under a recording. A day with nothing is all zeros.
  const resultFields = (r) => ({
    state: stateOf(r),
    score: r ? r.score : 0,
    secs: r ? r.secs : 0,
    tries: r ? r.tries : 0,
    badges: r ? r.badges : [],
  });

  return {
    async me(body) {
      const device = deviceOf(body);
      const given = (v) => v !== undefined && v !== null;
      const name = given(body.name) ? cleanName(body.name) : undefined;
      const world = given(body.world) ? cleanWorld(body.world) : undefined;
      await ready();
      let p = await ensure(device);
      if (name !== undefined || world !== undefined) {
        // (A name with nothing left in it goes back to the one they started with.)
        await store.setPlayer(device, { name: name === undefined ? undefined : name || defaultName(p.code), world }, now());
        p = await store.player(device);
      }
      const friends = (await store.friendsOf(device)).length;
      return { status: 200, body: { code: p.code, name: p.name, world: p.world, friends } };
    },

    async add(body) {
      const device = deviceOf(body);
      const wanted = readCode(body.code);
      await ready();
      const me = await ensure(device);
      if (wanted === me.code) throw new BadFriend('That\'s your own code.');
      const them = await byCode(body);
      const mine = await store.friendsOf(device);
      if (!mine.some((l) => l.friend === them.device)) {
        if (mine.length >= LIMITS.friends) throw new BadFriend(`You already have ${LIMITS.friends} friends.`);
        if ((await store.friendsOf(them.device)).length >= LIMITS.friends) throw new BadFriend(`That driver already has ${LIMITS.friends} friends.`);
        await store.link(device, them.device, now());
      }
      return { status: 200, body: { ok: true, friend: { code: them.code, name: them.name } } };
    },

    async remove(body) {
      const device = deviceOf(body);
      readCode(body.code);
      await ready();
      const them = await byCode(body);
      await store.unlink(device, them.device);
      return { status: 200, body: { ok: true } };
    },

    async notify(body) {
      const device = deviceOf(body);
      readCode(body.code);
      if (!MODES.includes(body.mode)) throw new BadFriend('mode must be all, big or none.');
      await ready();
      const them = await byCode(body);
      if (!await store.setNotify(device, them.device, body.mode)) throw new BadFriend('You aren\'t friends with that driver.', 403);
      return { status: 200, body: { ok: true, mode: body.mode } };
    },

    // The caller and every friend on one day: solved first (best score, then quickest), then out of tries,
    // then still playing, then not played; by name within a tie.
    async board(body) {
      const device = deviceOf(body);
      const day = dayOf(body);
      await ready();
      const me = await ensure(device);
      const links = await store.friendsOf(device);
      const devices = [device, ...links.map((l) => l.friend)];
      const notify = new Map(links.map((l) => [l.friend, l.notify]));
      const who = await byDevice(devices);
      const results = await resultsOn(devices, day);
      const streaks = await streaksOf(devices);
      const recorded = new Set(await store.runsOn(devices, day));
      const reacted = await store.reactionCounts(devices, day);
      const rows = devices.filter((d) => who.has(d)).map((d) => {
        const p = who.get(d);
        const s = streaks[d] || { streak: 0, best: 0, freezes: 0 };
        return {
          code: p.code,
          name: p.name,
          me: d === device,
          notify: d === device ? '' : notify.get(d),
          streak: s.streak,
          best: s.best,
          freezes: s.freezes,
          world: p.world,
          ...resultFields(results.get(d)),
          has_run: recorded.has(d),
          reactions: reacted[d] || 0,
        };
      });
      rows.sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state]
        || (a.state === 'solved' ? b.score - a.score || a.secs - b.secs : 0)
        || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
        || (a.code < b.code ? -1 : 1));
      const mine = results.get(device);
      return { status: 200, body: { day, me: { code: me.code, name: me.name }, unlocked: Boolean(mine && !mine.open), rows } };
    },

    async run(body) {
      const device = deviceOf(body);
      const day = dayOf(body);
      readCode(body.code);
      await ready();
      const them = await byCode(body);
      if (them.device !== device) {
        await linkTo(device, them);
        await mustHaveFinished(device, day);
      }
      const saved = await store.run(them.device, day);
      if (!saved) throw new BadFriend('There\'s no recording of that day.', 404, { none: true });
      const s = (await streaksOf([them.device]))[them.device] || { streak: 0, best: 0 };
      return {
        status: 200,
        body: {
          code: them.code,
          name: them.name,
          world: them.world,
          streak: s.streak,
          best: s.best,
          ...resultFields((await resultsOn([them.device], day)).get(them.device)),
          run: JSON.parse(saved.run),
          reactions: await reactionsOn(device, them.device, day),
        },
      };
    },

    // Sent by every game that finishes a daily, friends or no: so a phone that has never asked for a code
    // gets nothing kept, and isn't given one here.
    async save(body) {
      const device = deviceOf(body);
      const day = dayOf(body);
      if (!body.run || typeof body.run !== 'object' || Array.isArray(body.run)) throw new BadFriend('run must be an object.');
      const run = JSON.stringify(body.run);
      if (Buffer.byteLength(run) > LIMITS.runBytes) throw new BadFriend('run is too big.');
      await ready();
      if (!await store.player(device)) return { status: 200, body: { ok: false, reason: 'no profile' } };
      await store.saveRun(device, day, run, now());
      return { status: 200, body: { ok: true } };
    },

    async react(body) {
      const device = deviceOf(body);
      const day = dayOf(body);
      readCode(body.code);
      const kind = body.kind;
      if (typeof kind !== 'string' || (kind !== '' && !KIND.test(kind))) throw new BadFriend('kind must be a short name, or empty to take it back.');
      await ready();
      const them = await byCode(body);
      if (them.device === device) throw new BadFriend('You can\'t react to your own run.');
      await linkTo(device, them);
      await mustHaveFinished(device, day);
      if (kind === '') await store.unreact(device, them.device, day);
      else await store.react(device, them.device, day, kind, now());
      return { status: 200, body: { ok: true, reactions: await reactionsOn(device, them.device, day) } };
    },

    // What's new since the game last asked (it sends back the `now` it was given): reactions on the caller's
    // runs, friends' finished days, and anyone who added the caller.
    async bell(body) {
      const device = deviceOf(body);
      const since = body.since === undefined || body.since === null ? 0 : body.since;
      if (typeof since !== 'number' || !Number.isFinite(since) || since < 0) throw new BadFriend('since must be a time in milliseconds.');
      await ready();
      const at = now();
      const links = await store.friendsOf(device);
      const reactions = await store.reactionsTo(device, since, LIMITS.bell);
      const who = await byDevice([...new Set([...links.map((l) => l.friend), ...reactions.map((r) => r.from)])]);
      const items = [];
      for (const r of reactions) {
        const p = who.get(r.from);
        if (p) items.push({ type: 'reaction', code: p.code, name: p.name, kind: r.kind, day: r.day, at: r.at });
      }
      // Friends' days, the last few only (a phone's day can run a day either side of the server's), and only
      // as much as the caller asked to hear about each: everything, just a miss or a perfect, or nothing.
      const heard = new Map(links.filter((l) => l.notify !== 'none').map((l) => [l.friend, l.notify]));
      if (heard.size) {
        const n = daily.dayNumber(today());
        const results = await dailyStore.results([...heard.keys()], daily.dayName(n - LIMITS.bellDays), daily.dayName(n + 1));
        for (const r of results) {
          const p = who.get(r.device);
          // (No finished time: still open, or from before those were kept.)
          if (!p || r.open || !(r.finishedAt > since)) continue;
          const perfect = r.solved && r.badges.includes('perfect');
          if (heard.get(r.device) === 'big' && r.solved && !perfect) continue;
          items.push({ type: 'result', code: p.code, name: p.name, day: r.day, state: stateOf(r), score: r.score, perfect, at: r.finishedAt });
        }
      }
      for (const l of links) {
        const p = who.get(l.friend);
        if (p && !l.adder && l.createdAt > since) items.push({ type: 'friend', code: p.code, name: p.name, at: l.createdAt });
      }
      items.sort((a, b) => b.at - a.at);
      return { status: 200, body: { now: at, items: items.slice(0, LIMITS.bell) } };
    },
  };
}

module.exports = { createFriends, createMemoryStore, createPgStore, deviceOf, readCode, newCode, cleanName, cleanWorld, BadFriend, ALPHABET };
