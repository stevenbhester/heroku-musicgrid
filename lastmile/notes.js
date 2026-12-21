// Last Mile's milestone notes: every 100 jobs (job 100, 200, ...) a player may leave one sticky note on that
// job's board, for everyone who gets there after them. A note can carry a gift (a hint or a Call) for the
// first other player to take it.
//
// A note is one of a fixed list of sentences with three gaps (note_words.json, the same file the game ships)
// and a word for each gap. The words are the player's own, so what keeps the board fit to show is this:
//   - A word is letters only, with one hyphen at most, 2 to 16 characters. No digits, spaces or dots: nothing
//     that could be a phone number, a link or a handle, whoever is asking.
//   - Some words are never taken from anyone (note_blocked.json: slurs and the like).
//   - The game has an "over 18" switch, sent as `adult`. With it off, a player can only leave words from the
//     clean lists, and is only shown notes made of them. A note with any other word in it is `mature`.
//   - Anyone can report a note. It's gone from their own boards at once, and from everyone's but its writer's
//     once three players have reported it, until Steven clears it or removes it.
//
// Every player route is a POST with a JSON body, so a phone's secret `device` id never sits in a URL. And no
// device id ever goes out: a note says whether it's yours, and names its writer only to their friends.
//
//   POST /notes/board   { device, mark, adult? }                    -> { mark, count, mine, hidden_mine, claimed, notes }
//                       `notes` is 60 at most: yours first, then the newest first. `count` is how many there
//                       are for you to see. `mine` is whether you've left one here, `hidden_mine` that you
//                       have and it's a mature one you aren't being shown, `claimed` whether you've taken a
//                       gift here.
//   POST /notes/leave   { device, mark, tpl, words, gift?, adult? } -> { ok, note }
//                       400 { word } names the word that won't do; with { blocked: true } it's one the board
//                       takes from nobody.
//                       409 { already: true } when you've left one on that board: one each, and it stays.
//   POST /notes/claim   { device, id }                              -> { ok, gift }
//                       404 for no such note; 400 for your own, or one with no gift.
//                       409 { taken: true } when somebody got there first.
//                       409 { claimed: true } when you've had a gift from that board already: one each.
//   POST /notes/report  { device, id }                              -> { ok }
//                       Once each: again changes nothing. 404 for no such note; 400 for your own.
//
// A note is { id, tpl, words, nth, gift, taken, mine, mature } and, for your own and your friends', `name`.
// `mark` is the job (100, 200, ... 10000), `tpl` the sentence's place in the list, `words` its three words in
// the order the gaps come, `nth` which note on its board it was (the first is 1), `gift` 'hint', 'call' or ''.
//
// For Steven, with the admin key (app.js):
//   GET  /notes/admin?mark=100   -> { notes }   every note on a board (or on all of them, with no mark),
//                                   newest first: { id, mark, tpl, words, nth, gift, taken, mature, reports,
//                                   hidden, createdAt }
//   POST /notes/admin/remove { id } -> { ok }   the note is deleted for good
//   POST /notes/admin/clear  { id } -> { ok }   its reports stop counting, and it's back on the board
//
// Errors are { error } with 400 (bad input), 404 or 409.
// Kept in Postgres when there's a database, in memory otherwise (tests; a restart forgets them).

const LIST = require('./note_words.json');
const BLOCKED = require('./note_blocked.json');

const HEX32 = /^[0-9a-f]{32}$/;
const WORD = /^[a-z]+(-[a-z]+)?$/;
const KINDS = ['noun', 'verb', 'adj'];
const GIFTS = ['hint', 'call', ''];
const LIMITS = { step: 100, top: 10000, board: 60, slots: 3, wordMin: 2, wordMax: 16, reports: 3, admin: 2000 };

// Which kind of word each gap of each sentence takes, in the order the gaps come: a piece of a sentence that
// is exactly 'noun', 'verb' or 'adj' is a gap, anything else is its wording. Nothing here holds a word to its
// gap's kind (a player's own word can't be checked for that); it's only that a sentence which doesn't come to
// three gaps has no slots, and no note can be left with it.
const SLOTS = LIST.templates.map((pieces) => {
  const kinds = pieces.filter((piece) => KINDS.includes(piece));
  return kinds.length === LIMITS.slots ? kinds : null;
});
// Every clean word, whatever kind of gap it was listed for: clean in one is clean in any.
const CLEAN = [...new Set(KINDS.flatMap((kind) => LIST[kind]))];
const CLEAN_SET = new Set(CLEAN);
const isClean = (word) => CLEAN_SET.has(word);
// A note with a word that isn't on the clean lists. Worked out from its words each time it's read, never
// kept: so a word added to the lists later cleans the notes that already have it.
const isMature = (words) => !words.every(isClean);

const BLOCKED_EXACT = new Set(BLOCKED.exact);
// A word the board takes from nobody. Its hyphen is no way round: 'ab-cd' is looked up as 'abcd'.
function isBlocked(word) {
  const bare = word.replace(/-/g, '');
  return BLOCKED_EXACT.has(bare) || BLOCKED.contains.some((piece) => bare.includes(piece));
}

// Anything a route turns down: 400 unless it says otherwise, with whatever else the game needs to tell which
// refusal it was ({ word }, { blocked: true }, { already: true }, { taken: true }, { claimed: true }).
class BadNote extends Error {
  constructor(message, status = 400, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function objectOf(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadNote('Send a JSON object.');
  return body;
}

function deviceOf(body) {
  objectOf(body);
  if (typeof body.device !== 'string' || !HEX32.test(body.device)) throw new BadNote('device must be 32 hex characters.');
  return body.device;
}

function markOf(body) {
  const mark = body.mark;
  if (!Number.isInteger(mark) || mark < LIMITS.step || mark > LIMITS.top || mark % LIMITS.step !== 0) {
    throw new BadNote(`mark must be a job that's a multiple of ${LIMITS.step}, up to ${LIMITS.top}.`);
  }
  return mark;
}

function tplOf(body) {
  const tpl = body.tpl;
  if (!Number.isInteger(tpl) || tpl < 0 || tpl >= SLOTS.length || !SLOTS[tpl]) throw new BadNote('tpl must be one of the sentences.');
  return tpl;
}

// The game's "over 18" switch. Not sent is off.
function adultOf(body) {
  const adult = body.adult === undefined || body.adult === null ? false : body.adult;
  if (typeof adult !== 'boolean') throw new BadNote('adult must be true or false.');
  return adult;
}

// The three words as they're kept: lower case, no spaces round them. Each has to be a plain word, and not a
// blocked one, whoever is asking; and from the clean lists unless the player is over 18.
function wordsOf(body, adult) {
  const given = body.words;
  if (!Array.isArray(given) || given.length !== LIMITS.slots || given.some((w) => typeof w !== 'string')) {
    throw new BadNote(`words must be ${LIMITS.slots} words.`);
  }
  return given.map((w) => {
    const word = w.trim().toLowerCase();
    // (What comes back is only ever what this same phone sent, and not much of it.)
    const said = { word: word.slice(0, 40) };
    if (word.length < LIMITS.wordMin || word.length > LIMITS.wordMax || !WORD.test(word)) {
      throw new BadNote(`A word is ${LIMITS.wordMin} to ${LIMITS.wordMax} letters, with one hyphen at most.`, 400, said);
    }
    if (isBlocked(word)) throw new BadNote('The board won\'t take that word.', 400, { ...said, blocked: true });
    if (!adult && !isClean(word)) throw new BadNote('That word isn\'t on the list.', 400, said);
    return word;
  });
}

// (No gift said is no gift.)
function giftOf(body) {
  const gift = body.gift === undefined || body.gift === null ? '' : body.gift;
  if (!GIFTS.includes(gift)) throw new BadNote('gift must be hint, call or empty.');
  return gift;
}

function idOf(body) {
  if (!Number.isSafeInteger(body.id) || body.id < 1) throw new BadNote('id must be a note\'s id.');
  return body.id;
}

// A note as a store hands it over: { id, mark, device, tpl, words, gift, takenBy, createdAt, nth, reports },
// where `takenBy` is the device that took its gift ('' while nobody has), `nth` its place among its board's
// notes and `reports` how many players' reports count against it.
//
// A board is asked for with { limit, clean, hideAt }: `clean` is the words a note has to be made of (null for
// any), and a note with `hideAt` reports or more is only its writer's to see.
function createMemoryStore() {
  let notes = []; // in the order they were left, which is the order of their ids
  let last = 0;
  const reports = new Map(); // `${id}|${device}` -> { id, device, at, counted }
  const reportsOn = (id) => [...reports.values()].filter((r) => r.id === id && r.counted).length;
  const copy = (n) => ({
    ...n,
    words: [...n.words],
    nth: notes.filter((m) => m.mark === n.mark && m.id <= n.id).length,
    reports: reportsOn(n.id),
  });
  const newest = (device) => (a, b) => (b.device === device) - (a.device === device) || b.id - a.id;
  return {
    kind: 'memory',
    async ready() {},
    // Null when the device has a note on that board already.
    async add({ mark, device, tpl, words, gift, createdAt }) {
      if (notes.some((n) => n.mark === mark && n.device === device)) return null;
      last += 1;
      const note = { id: last, mark, device, tpl, words: [...words], gift, takenBy: '', createdAt };
      notes.push(note);
      return copy(note);
    },
    async note(id) {
      const n = notes.find((m) => m.id === id);
      return n ? copy(n) : null;
    },
    // The device's own note on that board, seen or not.
    async mine(mark, device) {
      const n = notes.find((m) => m.mark === mark && m.device === device);
      return n ? copy(n) : null;
    },
    // What the device may see of a board: { count, notes }, its own note first, then the newest first. Not a
    // note it has reported, nor one enough players have (unless it wrote it), nor one with a word outside `clean`.
    async board(mark, device, { limit, clean, hideAt }) {
      const allowed = clean ? new Set(clean) : null;
      const seen = notes.filter((n) => n.mark === mark
        && !reports.has(`${n.id}|${device}`)
        && (reportsOn(n.id) < hideAt || n.device === device)
        && (!allowed || n.words.every((w) => allowed.has(w))));
      return { count: seen.length, notes: seen.sort(newest(device)).slice(0, limit).map(copy) };
    },
    // Whether the device has taken a gift on that board.
    async claimed(mark, device) {
      return notes.some((n) => n.mark === mark && n.takenBy === device);
    },
    // 'ok' and the gift is the device's; 'taken' when it had gone already; 'claimed' when the device has had
    // one from that board. All in one step, so two taps at once can't both get through.
    async claim(id, device) {
      const n = notes.find((m) => m.id === id);
      if (!n || n.takenBy || !n.gift || n.device === device) return 'taken';
      if (notes.some((m) => m.mark === n.mark && m.takenBy === device)) return 'claimed';
      n.takenBy = device;
      return 'ok';
    },
    // Once a device a note: a second one changes nothing (and doesn't count again after a clear).
    async report(id, device, at) {
      if (notes.some((n) => n.id === id) && !reports.has(`${id}|${device}`)) reports.set(`${id}|${device}`, { id, device, at, counted: true });
    },
    // Every note on a board, or on all of them for a null mark: newest first.
    async all(mark, limit) {
      return notes.filter((n) => mark === null || n.mark === mark).sort((a, b) => b.id - a.id).slice(0, limit).map(copy);
    },
    // False when there's no such note. Its reports go with it.
    async remove(id) {
      if (!notes.some((n) => n.id === id)) return false;
      notes = notes.filter((n) => n.id !== id);
      for (const [key, r] of reports) if (r.id === id) reports.delete(key);
      return true;
    },
    // The reports it has stop counting. They're kept, so the players who made them still don't see it and
    // can't put it back under by reporting it again.
    async clear(id) {
      if (!notes.some((n) => n.id === id)) return false;
      for (const r of reports.values()) if (r.id === id) r.counted = false;
      return true;
    },
  };
}

// Through the daily results' pool (app.js), or one of its own for a url. Ids are BIGSERIAL, which comes back
// as text: hence the Number()s.
function createPgStore({ pool, url }) {
  if (!pool) {
    const { Pool } = require('pg'); // eslint-disable-line global-require
    pool = new Pool({
      connectionString: url,
      max: 2, // it shares the database with MusicGrid's own pool
      ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
    });
    pool.on('error', (err) => console.error(`[lm notes] Idle database connection: ${err.message}`));
  }
  const note = (r) => ({
    id: Number(r.id), mark: r.mark, device: r.device, tpl: r.tpl, words: r.words, gift: r.gift,
    takenBy: r.taken_by || '', createdAt: Number(r.created_at), nth: r.nth, reports: r.reports,
  });
  const COLUMNS = 'n.id, n.mark, n.device, n.tpl, n.words, n.gift, n.taken_by, n.created_at';
  // (A note's place on its board is how many were left there up to it: ids only go up.)
  const NTH = '(SELECT count(*)::int FROM lm_notes m WHERE m.mark = n.mark AND m.id <= n.id) AS nth';
  const REPORTS = '(SELECT count(*)::int FROM lm_note_reports r WHERE r.note_id = n.id AND r.counted) AS reports';
  let made = null;
  return {
    kind: 'postgres',
    ready() {
      made = made || (async () => {
        await pool.query(`CREATE TABLE IF NOT EXISTS lm_notes (
          id BIGSERIAL PRIMARY KEY, mark INTEGER NOT NULL, device TEXT NOT NULL, tpl INTEGER NOT NULL,
          words JSONB NOT NULL, gift TEXT NOT NULL DEFAULT '', taken_by TEXT, created_at BIGINT NOT NULL,
          UNIQUE (mark, device))`);
        await pool.query('CREATE INDEX IF NOT EXISTS lm_notes_board ON lm_notes (mark, id)');
        // One gift a board each, and the database is what holds to it: a second note on the same board can't
        // be given the same taker, however close together the two asks come.
        await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS lm_notes_one_gift ON lm_notes (mark, taken_by) WHERE taken_by IS NOT NULL');
        // (`counted` goes false when Steven clears a note: see clear.)
        await pool.query(`CREATE TABLE IF NOT EXISTS lm_note_reports (
          note_id BIGINT NOT NULL REFERENCES lm_notes (id) ON DELETE CASCADE, device TEXT NOT NULL, at BIGINT NOT NULL,
          counted BOOLEAN NOT NULL DEFAULT true, PRIMARY KEY (note_id, device))`);
      })().catch((err) => { made = null; throw err; });
      return made;
    },
    async add({ mark, device, tpl, words, gift, createdAt }) {
      const res = await pool.query(
        `INSERT INTO lm_notes (mark, device, tpl, words, gift, created_at) VALUES ($1, $2, $3, $4::jsonb, $5, $6)
         ON CONFLICT (mark, device) DO NOTHING RETURNING id`,
        [mark, device, tpl, JSON.stringify(words), gift, createdAt]);
      return res.rows.length ? this.note(Number(res.rows[0].id)) : null;
    },
    async note(id) {
      const res = await pool.query(`SELECT ${COLUMNS}, ${NTH}, ${REPORTS} FROM lm_notes n WHERE n.id = $1`, [id]);
      return res.rows.length ? note(res.rows[0]) : null;
    },
    async mine(mark, device) {
      const res = await pool.query(`SELECT ${COLUMNS}, ${NTH}, ${REPORTS} FROM lm_notes n WHERE n.mark = $1 AND n.device = $2`, [mark, device]);
      return res.rows.length ? note(res.rows[0]) : null;
    },
    // (`words <@ list` is true when every one of a note's words is somewhere in the list. Places on the board
    // are counted before anything is left out, so a note's `nth` is the same whoever is looking.)
    async board(mark, device, { limit, clean, hideAt }) {
      const res = await pool.query(
        `WITH placed AS (
           SELECT ${COLUMNS}, (row_number() OVER (ORDER BY n.id))::int AS nth, ${REPORTS} FROM lm_notes n WHERE n.mark = $1),
         seen AS (
           SELECT * FROM placed p
           WHERE NOT EXISTS (SELECT 1 FROM lm_note_reports r WHERE r.note_id = p.id AND r.device = $2)
             AND (p.reports < $3 OR p.device = $2)
             AND ($4::jsonb IS NULL OR p.words <@ $4::jsonb))
         SELECT seen.*, (SELECT count(*)::int FROM seen) AS total FROM seen
         ORDER BY (device = $2) DESC, id DESC LIMIT $5`,
        [mark, device, hideAt, clean ? JSON.stringify(clean) : null, limit]);
      return { count: res.rows.length ? res.rows[0].total : 0, notes: res.rows.map(note) };
    },
    async claimed(mark, device) {
      const res = await pool.query('SELECT 1 FROM lm_notes WHERE mark = $1 AND taken_by = $2 LIMIT 1', [mark, device]);
      return res.rows.length > 0;
    },
    // One statement: it only takes a gift nobody has, so of two phones after the same note the second finds
    // no row to change; and the index above refuses a phone its second gift on a board (error 23505).
    async claim(id, device) {
      try {
        const res = await pool.query(
          `UPDATE lm_notes SET taken_by = $2 WHERE id = $1 AND taken_by IS NULL AND gift <> '' AND device <> $2 RETURNING id`, [id, device]);
        return res.rowCount === 1 ? 'ok' : 'taken';
      } catch (err) {
        if (err.code === '23505') return 'claimed';
        throw err;
      }
    },
    async report(id, device, at) {
      try {
        await pool.query('INSERT INTO lm_note_reports (note_id, device, at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [id, device, at]);
      } catch (err) {
        if (err.code !== '23503') throw err; // (the note was removed a moment ago: nothing to report)
      }
    },
    async all(mark, limit) {
      const res = await pool.query(
        `SELECT * FROM (
           SELECT ${COLUMNS}, (row_number() OVER (PARTITION BY n.mark ORDER BY n.id))::int AS nth, ${REPORTS}
           FROM lm_notes n WHERE $1::int IS NULL OR n.mark = $1) a
         ORDER BY id DESC LIMIT $2`, [mark, limit]);
      return res.rows.map(note);
    },
    async remove(id) {
      const res = await pool.query('DELETE FROM lm_notes WHERE id = $1', [id]);
      return res.rowCount === 1;
    },
    async clear(id) {
      const res = await pool.query('SELECT 1 FROM lm_notes WHERE id = $1', [id]);
      if (!res.rows.length) return false;
      await pool.query('UPDATE lm_note_reports SET counted = false WHERE note_id = $1', [id]);
      return true;
    },
  };
}

// `store` is one of the two above. `friendsStore` is the friends' store (friends.js), read and never written:
// it's where a writer's name comes from, and who may see it. Without one, no note has a name.
function createNotes({ store, friendsStore = null, now = () => Date.now() }) {
  const ready = async () => {
    await store.ready();
    if (friendsStore) await friendsStore.ready();
  };

  // { device: name } for those of `authors` the viewer may know by name: the viewer, and the viewer's friends.
  // (A phone that has never asked for a friend code has no name, its own notes included.)
  async function namesFor(viewer, authors) {
    if (!friendsStore || !authors.length) return new Map();
    const known = new Set([viewer, ...(await friendsStore.friendsOf(viewer)).map((l) => l.friend)]);
    const wanted = [...new Set(authors)].filter((d) => known.has(d));
    if (!wanted.length) return new Map();
    return new Map((await friendsStore.players(wanted)).map((p) => [p.device, p.name]));
  }

  // A note as `viewer` sees it. Whose it is and who took its gift never go out.
  const view = (n, viewer, names) => {
    const out = {
      id: n.id, tpl: n.tpl, words: n.words, nth: n.nth, gift: n.gift, taken: Boolean(n.takenBy), mine: n.device === viewer, mature: isMature(n.words),
    };
    if (names.has(n.device)) out.name = names.get(n.device);
    return out;
  };

  // A note as Steven sees it: everything but whose it is.
  const adminView = (n) => ({
    id: n.id,
    mark: n.mark,
    tpl: n.tpl,
    words: n.words,
    nth: n.nth,
    gift: n.gift,
    taken: Boolean(n.takenBy),
    mature: isMature(n.words),
    reports: n.reports,
    hidden: n.reports >= LIMITS.reports,
    createdAt: n.createdAt,
  });

  // A note by the id in the body, or a 404.
  async function byId(body) {
    const note = await store.note(idOf(body));
    if (!note) throw new BadNote('There\'s no such note.', 404);
    return note;
  }

  return {
    async board(body) {
      const device = deviceOf(body);
      const mark = markOf(body);
      const adult = adultOf(body);
      await ready();
      const { count, notes: rows } = await store.board(mark, device, { limit: LIMITS.board, clean: adult ? null : CLEAN, hideAt: LIMITS.reports });
      const names = await namesFor(device, rows.map((n) => n.device));
      // (Their own comes first whenever it's there to see: so if it isn't in what came back, it was left out.)
      const own = await store.mine(mark, device);
      return {
        status: 200,
        body: {
          mark,
          count,
          mine: Boolean(own),
          hidden_mine: Boolean(own) && !rows.some((n) => n.device === device),
          claimed: await store.claimed(mark, device),
          notes: rows.map((n) => view(n, device, names)),
        },
      };
    },

    async leave(body) {
      const device = deviceOf(body);
      const mark = markOf(body);
      const tpl = tplOf(body);
      const words = wordsOf(body, adultOf(body));
      const gift = giftOf(body);
      await ready();
      const note = await store.add({ mark, device, tpl, words, gift, createdAt: now() });
      if (!note) throw new BadNote('You\'ve already left a note on that board.', 409, { already: true });
      return { status: 200, body: { ok: true, note: view(note, device, await namesFor(device, [device])) } };
    },

    // (Nothing here about who may see the note: a player is never given the id of one they can't.)
    async claim(body) {
      const device = deviceOf(body);
      idOf(body);
      await ready();
      const note = await byId(body);
      if (note.device === device) throw new BadNote('That\'s your own note.');
      if (!note.gift) throw new BadNote('That note has no gift.');
      const went = await store.claim(note.id, device);
      if (went === 'claimed') throw new BadNote('You\'ve already taken a gift from that board.', 409, { claimed: true });
      if (went !== 'ok') {
        // (A phone that has had its gift from this board is told that as well: the same note tapped twice.)
        const had = await store.claimed(note.mark, device);
        throw new BadNote('Somebody already took that gift.', 409, had ? { taken: true, claimed: true } : { taken: true });
      }
      return { status: 200, body: { ok: true, gift: note.gift } };
    },

    async report(body) {
      const device = deviceOf(body);
      idOf(body);
      await ready();
      const note = await byId(body);
      if (note.device === device) throw new BadNote('That\'s your own note.');
      await store.report(note.id, device, now());
      return { status: 200, body: { ok: true } };
    },

    // The three below are Steven's: app.js asks for the admin key before it gets here.
    // (`query` is the address's ?mark=100, so the mark comes as text.)
    async adminList(query) {
      const given = query && query.mark;
      const mark = given === undefined || given === '' ? null : markOf({ mark: /^\d{1,6}$/.test(String(given)) ? Number(given) : NaN });
      await ready();
      return { status: 200, body: { notes: (await store.all(mark, LIMITS.admin)).map(adminView) } };
    },

    async adminRemove(body) {
      const id = idOf(objectOf(body));
      await ready();
      if (!await store.remove(id)) throw new BadNote('There\'s no such note.', 404);
      return { status: 200, body: { ok: true } };
    },

    async adminClear(body) {
      const id = idOf(objectOf(body));
      await ready();
      if (!await store.clear(id)) throw new BadNote('There\'s no such note.', 404);
      return { status: 200, body: { ok: true } };
    },
  };
}

module.exports = { createNotes, createMemoryStore, createPgStore, deviceOf, isClean, isMature, isBlocked, BadNote, LIST, BLOCKED, SLOTS, LIMITS };
