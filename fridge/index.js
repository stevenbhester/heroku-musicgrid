// The Fridge: a small shared planning board, mounted at /ff by server.js.
//
// The whole board is one row of ff_board: its state as JSON, changed under a row lock, with a
// version number. Every change is an action that says what a person did ("move slot s12 to
// that day at 10:30"), never the whole board, so two people editing at once do not erase each
// other. Every action also writes a row to ff_log with what it changed, which is what Undo and
// the "what happened while you were gone" list read.
//
// Every route needs the passcode in the x-ff-key header (the FRIDGE_KEY config var; without it
// everything answers 503), except /live, which takes a one-use ticket instead, because an
// EventSource cannot send headers and a passcode does not belong in a URL.
//
//   GET  /ff/check            200 when the passcode is right
//   GET  /ff/state?v=         { v, state, now }, or { unchanged: true } when v is current
//   POST /ff/act              { who, action: { type, ... } } -> { v, state, logId, out }. Types are in ACTIONS
//   GET  /ff/log?since=       log lines newer than that id (or the latest 60), newest first
//   POST /ff/ticket           { ticket }, good once, for 30 seconds
//   GET  /ff/live?ticket=     text/event-stream: a "state" event after every change
//   POST /ff/import           loads a starting board. Refuses if there are already ideas
//   POST /ff/wipe             also needs ADMIN_KEY in x-ff-admin. Deletes everything
//
// Times are minutes after midnight, Central time, beside a YYYY-MM-DD day. The device's own
// time zone is never used.

'use strict';
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { Pool } = require('pg');

const router = express.Router();

const ALLOWED_ORIGINS = /^(https:\/\/(www\.)?stevenhester\.com|http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(:\d+)?)$/;
router.use((req, res, next) => {
  const o = req.get('origin');
  if (o && !ALLOWED_ORIGINS.test(o)) return res.status(403).json({ error: 'Not from here' });
  next();
});
router.use(cors({
  origin: (origin, cb) => cb(null, !origin || ALLOWED_ORIGINS.test(origin)),
  methods: ['GET', 'POST'], allowedHeaders: ['content-type', 'x-ff-key', 'x-ff-admin'], maxAge: 86400,
}));
router.use(express.json({ limit: '64kb' }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
  max: 2, // the database is shared with everything else on this server
});
pool.on('error', e => console.error('[ff] idle db error:', e.message));

let ready = null;
function schema() {
  if (!ready) {
    ready = pool.query(`CREATE TABLE IF NOT EXISTS ff_board (
        id TEXT PRIMARY KEY, state JSONB NOT NULL, version INTEGER NOT NULL DEFAULT 1)`)
      .then(() => pool.query(`CREATE TABLE IF NOT EXISTS ff_log (
        id BIGSERIAL PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT now(),
        who TEXT, verb TEXT NOT NULL, target TEXT, before JSONB, after JSONB, undone BOOLEAN NOT NULL DEFAULT false)`))
      .catch(e => { ready = null; throw e; });
  }
  return ready;
}

// ---------- the passcode ----------

const norm = s => String(s == null ? '' : s).trim().toLowerCase();   // phones capitalize the first letter
const clientIp = req => {
  const f = String(req.get('x-forwarded-for') || '').split(',').map(s => s.trim()).filter(Boolean);
  return f[f.length - 1] || req.ip || 'unknown';
};
const same = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};

// Counts per key inside a window.
function limiter(max, windowMs) {
  const hits = new Map();
  return {
    over(key) { const h = hits.get(key); return !!h && Date.now() - h.at < windowMs && h.n >= max; },
    add(key) {
      const now = Date.now(); let h = hits.get(key);
      if (!h || now - h.at >= windowMs) { h = { at: now, n: 0 }; hits.set(key, h); }
      h.n++;
      if (hits.size > 5000) for (const [k, v] of hits) if (now - v.at >= windowMs) hits.delete(k);
    },
  };
}
const wrongKeys = limiter(60, 3600e3);   // per address. A whole household shares one wifi, so this is generous
const actions = limiter(60, 60e3);       // per person

router.use((req, res, next) => {
  if (req.method === 'OPTIONS' || req.path === '/live') return next();
  const key = norm(process.env.FRIDGE_KEY);
  if (!key) return res.status(503).json({ error: 'Set FRIDGE_KEY in the Heroku config vars' });
  const ip = clientIp(req);
  if (wrongKeys.over(ip)) return res.status(429).json({ error: 'Too many wrong passwords. Try again in an hour.' });
  if (!same(norm(req.get('x-ff-key')), key)) { wrongKeys.add(ip); return res.status(401).json({ error: 'Wrong password' }); }
  next();
});

// ---------- small things ----------

class Oops extends Error {
  constructor(message, status = 400, code) { super(message); this.status = status; this.code = code; }
}
const fail = (res, e) => {
  if (e instanceof Oops) return res.status(e.status).json({ error: e.message, code: e.code });
  console.error('[ff]', e);
  res.status(500).json({ error: 'Something went wrong on the server. Try again.' });
};

const TZ = 'America/Chicago';
const clockParts = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
// Where the clock on the kitchen wall is: { day: 'YYYY-MM-DD', min: minutes after midnight }.
function wallClock(ms = Date.now()) {
  const p = {};
  for (const x of clockParts.formatToParts(new Date(ms))) p[x.type] = x.value;
  return { day: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute) };
}
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const dayName = day => WEEKDAYS[new Date(day + 'T12:00:00Z').getUTCDay()];
// 10:30, 2:00; am or pm only where the day sheet (7am to 10pm) leaves it unclear.
function clock(min) {
  const h = Math.floor(min / 60), m = String(min % 60).padStart(2, '0');
  return `${((h + 11) % 12) + 1}:${m}${h < 10 ? 'am' : h >= 19 ? 'pm' : ''}`;
}
const when = (day, start) => `${dayName(day)} ${clock(start)}`;
const hhmm = v => { const m = /^(\d{1,2}):(\d\d)$/.exec(String(v)); return m ? Number(m[1]) * 60 + Number(m[2]) : NaN; };

const text = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
function cleanLink(v) {
  let s = text(v, 300);
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s) && /^[\w-]+(\.[\w-]+)+/.test(s)) s = 'https://' + s;
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.href.slice(0, 300);
  } catch {}
  throw new Oops('A link needs to start with http or https');
}
const clamp = (v, lo, hi, dflt) => { const n = Number(v); return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };

const DAY_START = 7 * 60, DAY_END = 22 * 60, STEP = 30;
const TYPES = ['outing', 'kids', 'food', 'shopping', 'babysitting'];
const TYPE_ICON = { outing: 'outing', kids: 'kids', food: 'food', shopping: 'shopping', babysitting: 'ticket' };
const ICONS = ['museum', 'train', 'ferris-wheel', 'book', 'fort', 'tent', 'cart', 'whisk', 'ticket', 'map', 'outing', 'kids', 'food', 'shopping', 'babysitting', 'star'];
const MAGNETS = ['banana', 'dinosaur', 'taco', 'pickle', 'cactus', 'armadillo', 'boot', 'donut', 'lobster', 'train', 'rocket', 'mushroom',
  'whale', 'pizza', 'owl', 'snail', 'strawberry', 'guitar', 'frog', 'crab', 'avocado', 'hotdog', 'bee', 'moon'];
const REASONS = ['nap', 'far', 'tired', 'busy', 'other'];
const STICKERS = ['heart', 'laugh', 'train', 'cookie', 'dinosaur', 'monkey', 'zzz', 'icecube', 'pickleball'];
const BANDS = ['needsParent', 'canSit', 'away'];
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZAEIOUAEIOSTRNLHDMY!?';

function cleanDay(S, v) {
  if (!S.days.includes(v)) throw new Oops('That day is not on the fridge');
  return v;
}
function cleanStart(v) {
  const n = Math.round(Number(v) / STEP) * STEP;
  if (!isFinite(n) || n < DAY_START || n > DAY_END - STEP) throw new Oops('Pick a time between 7am and 10pm');
  return n;
}
function cleanLen(v, start, dflt) {
  let n = Math.round(Number(v) / STEP) * STEP;
  if (!isFinite(n) || n < STEP) n = dflt || 90;
  return Math.max(STEP, Math.min(n, DAY_END - start));
}

// ---------- the board ----------

const COLLS = ['people', 'ideas', 'slots', 'notes', 'stickers', 'bands', 'letters', 'pokes', 'kidPicks', 'leftovers'];

function newLetters() {
  // A jumble along the bottom of the door, spaced so a phone can tell the letters apart.
  // x and y are fractions of the letter board.
  return LETTERS.split('').map((ch, i) => ({
    id: 'L' + (i + 1), ch,
    x: Math.round((0.06 + (i % 12) * 0.08 + ((i * 7) % 5) * 0.004) * 1000) / 1000,
    y: Math.round((0.5 + Math.floor(i / 12) * 0.125 + ((i * 3) % 4) * 0.008) * 1000) / 1000,
    rot: ((i * 37) % 21) - 10,
  }));
}
function blank() {
  const S = { days: [], meta: {}, seq: 0 };
  for (const c of COLLS) S[c] = [];
  S.letters = newLetters();
  return S;
}
const nid = (S, prefix) => prefix + (++S.seq);
const byId = (list, id) => list.find(x => x.id === id);
function need(list, id, what) {
  const x = typeof id === 'string' ? byId(list, id) : null;
  if (!x) throw new Oops(`That ${what} is not on the fridge any more`, 404);
  return x;
}
const touch = (idea, now) => { idea.touched = now; };
const short = t => (t.length > 40 ? t.slice(0, 38).trimEnd() + '…' : t);

// What a person can do. Each takes (S, me, a, now), changes S, and returns
// { say: a sentence for the log, target: the idea it was about, out: anything to send back }.
const ACTIONS = {
  join(S, me, a) {
    const name = text(a.name, 24);
    if (!name) throw new Oops('Type a name');
    let p = S.people.find(x => norm(x.name) === norm(name));
    const isNew = !p || !p.joined;
    if (!p) {
      if (S.people.length >= 60) throw new Oops('The fridge is out of room for new people');
      p = { id: nid(S, 'p'), name, magnet: null, kid: false, joined: false, lastSeen: 0 };
      S.people.push(p);
    }
    if (a.magnet != null) {
      if (!MAGNETS.includes(a.magnet)) throw new Oops('Pick a magnet');
      if (S.people.some(x => x !== p && x.magnet === a.magnet)) throw new Oops('Somebody just took that magnet. Pick another.');
      p.magnet = a.magnet;
    }
    if (!p.magnet) throw new Oops('Pick a magnet', 400, 'magnet');
    p.joined = true;
    return { say: isNew ? `${p.name} put a magnet on the fridge` : `${p.name} is back`, out: { me: p.id }, quiet: !isNew && a.magnet == null };
  },

  hello(S, me, a, now) { me.lastSeen = now; return { quiet: true }; },

  setMagnet(S, me, a) {
    if (!MAGNETS.includes(a.magnet)) throw new Oops('Pick a magnet');
    if (S.people.some(x => x !== me && x.magnet === a.magnet)) throw new Oops('Somebody already has that magnet');
    me.magnet = a.magnet;
    return { say: `${me.name} swapped magnets` };
  },

  addPerson(S, me, a) {
    const name = text(a.name, 24);
    if (!name) throw new Oops('Type a name');
    if (S.people.some(x => norm(x.name) === norm(name))) throw new Oops(`${name} is already on the fridge`);
    if (S.people.length >= 60) throw new Oops('The fridge is out of room for new people');
    const p = { id: nid(S, 'p'), name, magnet: null, kid: a.kid !== false, joined: false, lastSeen: 0 };
    S.people.push(p);
    return { say: `${me.name} added ${p.name}`, out: { personId: p.id } };
  },

  addIdea(S, me, a, now) {
    const title = text(a.title, 80);
    if (!title) throw new Oops('An idea needs a title');
    if (S.ideas.length >= 200) throw new Oops('The fridge is full: 200 ideas is the limit');
    const type = TYPES.includes(a.kind) ? a.kind : 'outing';
    const idea = {
      id: nid(S, 'i'), title, type, icon: ICONS.includes(a.icon) ? a.icon : TYPE_ICON[type],
      place: text(a.place, 140), area: '', link: cleanLink(a.link), outdoor: !!a.outdoor,
      minutes: cleanLen(a.minutes, DAY_START, 90), hours: null, hint: '', confirm: false,
      wants: [me.id], suggestedFor: [], frozen: false, by: me.id, at: now, touched: now,
    };
    S.ideas.push(idea);
    const note = text(a.note, 500);
    if (note) S.notes.push({ id: nid(S, 'n'), ideaId: idea.id, by: me.id, text: note, at: now });
    return { say: `${me.name} added "${short(title)}"`, target: idea.id, out: { ideaId: idea.id } };
  },

  editIdea(S, me, a, now) {
    const idea = need(S.ideas, a.id, 'idea');
    if (a.title !== undefined) { const t = text(a.title, 80); if (!t) throw new Oops('An idea needs a title'); idea.title = t; }
    if (a.kind !== undefined && TYPES.includes(a.kind)) {   // "kind" here, because "type" is the action's own name
      if (idea.icon === TYPE_ICON[idea.type]) idea.icon = TYPE_ICON[a.kind];
      idea.type = a.kind;
    }
    if (a.place !== undefined) idea.place = text(a.place, 140);
    if (a.link !== undefined) idea.link = cleanLink(a.link);
    if (a.outdoor !== undefined) idea.outdoor = !!a.outdoor;
    if (a.minutes !== undefined) idea.minutes = cleanLen(a.minutes, DAY_START, idea.minutes);
    touch(idea, now);
    return { say: `${me.name} edited "${short(idea.title)}"`, target: idea.id };
  },

  delIdea(S, me, a) {
    const idea = need(S.ideas, a.id, 'idea');
    if (S.slots.some(s => s.ideaId === idea.id && s.locked)) throw new Oops("It's locked. Unlock it first.");
    S.ideas = S.ideas.filter(x => x !== idea);
    for (const c of ['slots', 'notes', 'stickers', 'pokes', 'leftovers']) S[c] = S[c].filter(x => x.ideaId !== idea.id);
    S.kidPicks = S.kidPicks.filter(x => x.id !== idea.id);
    return { say: `${me.name} threw away "${short(idea.title)}"`, target: idea.id };
  },

  freeze(S, me, a, now) {
    const idea = need(S.ideas, a.id, 'idea');
    const on = a.on !== false;
    if (on) {
      if (S.slots.some(s => s.ideaId === idea.id && s.locked)) throw new Oops("It's locked. Unlock it first.");
      S.slots = S.slots.filter(s => s.ideaId !== idea.id);
    }
    idea.frozen = on;
    touch(idea, now);
    return { say: on ? `${me.name} put "${short(idea.title)}" in the freezer` : `${me.name} took "${short(idea.title)}" out of the freezer`, target: idea.id };
  },

  want(S, me, a, now) {
    const idea = need(S.ideas, a.id, 'idea');
    const on = a.on !== false;
    idea.wants = (idea.wants || []).filter(id => id !== me.id);
    if (on) idea.wants.push(me.id);
    touch(idea, now);
    return { say: on ? `${me.name} wants to do "${short(idea.title)}"` : `${me.name} took back "I want to" on "${short(idea.title)}"`, target: idea.id };
  },

  place(S, me, a, now) {
    const idea = need(S.ideas, a.ideaId, 'idea');
    const mine = S.slots.filter(s => s.ideaId === idea.id);
    if (mine.some(s => s.locked)) throw new Oops("It's locked. Unlock it to try another time.", 409, 'locked');
    if (mine.length >= 3) throw new Oops('Three pencil times at once is the limit. Move one, or take one off.');
    const day = cleanDay(S, a.day), start = cleanStart(a.start);
    if (mine.some(s => s.day === day && s.start === start)) throw new Oops('It is already pencilled in for then');
    const slot = { id: nid(S, 's'), ideaId: idea.id, day, start, minutes: cleanLen(a.minutes, start, idea.minutes), locked: false, votes: {}, by: me.id };
    S.slots.push(slot);
    idea.frozen = false;
    touch(idea, now);
    return { say: `${me.name} pencilled in "${short(idea.title)}" for ${when(day, start)}`, target: idea.id, out: { slotId: slot.id } };
  },

  move(S, me, a, now) {
    const slot = need(S.slots, a.slotId, 'time');
    const idea = need(S.ideas, slot.ideaId, 'idea');
    if (slot.locked) throw new Oops("It's locked. Unlock it first.", 409, 'locked');
    const day = a.day === undefined ? slot.day : cleanDay(S, a.day);
    const start = a.start === undefined ? slot.start : cleanStart(a.start);
    const minutes = cleanLen(a.minutes === undefined ? slot.minutes : a.minutes, start, slot.minutes);
    if (S.slots.some(s => s !== slot && s.ideaId === idea.id && s.day === day && s.start === start)) throw new Oops('It is already pencilled in for then');
    const moved = day !== slot.day || start !== slot.start;
    // A small nudge keeps everyone's votes. A real move is a new question, so the votes start over.
    const fresh = day !== slot.day || Math.abs(start - slot.start) > 60;
    let say;
    if (moved) {
      const had = Object.keys(slot.votes).filter(id => id !== me.id).length;
      if (fresh) slot.votes = slot.votes[me.id] ? { [me.id]: slot.votes[me.id] } : {};
      delete slot.placeholderTime;
      say = `${me.name} moved "${short(idea.title)}" to ${when(day, start)}${fresh && had ? ' (votes start over)' : ''}`;
    } else {
      say = `${me.name} made "${short(idea.title)}" ${minutes >= 60 ? (minutes / 60) + (minutes === 60 ? ' hour' : ' hours') : minutes + ' minutes'} long`;
    }
    slot.day = day; slot.start = start; slot.minutes = minutes;
    touch(idea, now);
    return { say, target: idea.id };
  },

  unplace(S, me, a, now) {
    const slot = need(S.slots, a.slotId, 'time');
    const idea = need(S.ideas, slot.ideaId, 'idea');
    if (slot.locked) throw new Oops("It's locked. Unlock it first.", 409, 'locked');
    S.slots = S.slots.filter(s => s !== slot);
    S.pokes = S.pokes.filter(p => p.slotId !== slot.id);
    touch(idea, now);
    return { say: `${me.name} took "${short(idea.title)}" off ${when(slot.day, slot.start)}`, target: idea.id };
  },

  vote(S, me, a, now) {
    const slot = need(S.slots, a.slotId, 'time');
    const idea = need(S.ideas, slot.ideaId, 'idea');
    const where = `"${short(idea.title)}" ${when(slot.day, slot.start)}`;
    let say;
    if (a.v == null) {
      delete slot.votes[me.id];
      say = `${me.name} took back a vote on ${where}`;
    } else if (a.v === 'in') {
      const bringing = (Array.isArray(a.bringing) ? a.bringing : []).filter(id => S.people.some(p => p.id === id && p.kid)).slice(0, 12);
      slot.votes[me.id] = { v: 'in', bringing: [...new Set(bringing)] };
      const kids = slot.votes[me.id].bringing.map(id => byId(S.people, id).name);
      say = `${me.name} is in for ${where}${kids.length ? ', bringing ' + kids.join(' and ') : ''}`;
    } else if (a.v === 'out') {
      slot.votes[me.id] = { v: 'out' };
      say = `${me.name} said go without me on ${where}`;
    } else if (a.v === 'no') {
      const why = REASONS.includes(a.why) ? a.why : undefined;
      slot.votes[me.id] = why ? { v: 'no', why } : { v: 'no' };
      say = `${me.name} said not then on ${where}`;
    } else throw new Oops('Pick in, go without me, or not then');
    S.pokes = S.pokes.filter(p => !(p.to === me.id && p.slotId === slot.id));
    touch(idea, now);
    return { say, target: idea.id };
  },

  lock(S, me, a, now) {
    const slot = need(S.slots, a.slotId, 'time');
    const idea = need(S.ideas, slot.ideaId, 'idea');
    const on = a.on !== false;
    slot.locked = on;
    if (on) {
      delete slot.placeholderTime;
      const gone = S.slots.filter(s => s.ideaId === idea.id && s !== slot).map(s => s.id);
      S.slots = S.slots.filter(s => !gone.includes(s.id));
      S.pokes = S.pokes.filter(p => !gone.includes(p.slotId));
    }
    touch(idea, now);
    return { say: on ? `${me.name} locked in "${short(idea.title)}" for ${when(slot.day, slot.start)}` : `${me.name} unlocked "${short(idea.title)}"`, target: idea.id };
  },

  note(S, me, a, now) {
    const idea = need(S.ideas, a.ideaId, 'idea');
    const t = text(a.text, 500);
    if (!t) throw new Oops('Write something first');
    if (S.notes.filter(n => n.ideaId === idea.id).length >= 80) throw new Oops('That paper is out of room for notes');
    const note = { id: nid(S, 'n'), ideaId: idea.id, by: me.id, text: t, at: now };
    S.notes.push(note);
    touch(idea, now);
    return { say: `${me.name} wrote on "${short(idea.title)}": ${short(t)}`, target: idea.id, out: { noteId: note.id } };
  },

  delNote(S, me, a) {
    const note = need(S.notes, a.id, 'note');
    S.notes = S.notes.filter(n => n !== note);
    const idea = byId(S.ideas, note.ideaId);
    return { say: `${me.name} erased a note${idea ? ` on "${short(idea.title)}"` : ''}`, target: note.ideaId };
  },

  sticker(S, me, a, now) {
    const idea = need(S.ideas, a.ideaId, 'idea');
    if (!STICKERS.includes(a.kind)) throw new Oops('That sticker fell off the sheet');
    const mine = S.stickers.filter(s => s.ideaId === idea.id);
    if (mine.length >= 14) S.stickers = S.stickers.filter(s => s !== mine[0]);
    S.stickers.push({
      id: nid(S, 'k'), ideaId: idea.id, by: me.id, kind: a.kind,
      x: Math.round(clamp(a.x, 0, 1, 0.5) * 1000) / 1000, y: Math.round(clamp(a.y, 0, 1, 0.5) * 1000) / 1000,
      rot: Math.round(clamp(a.rot, -25, 25, 0)), at: now,
    });
    touch(idea, now);
    const names = { heart: 'a heart', laugh: 'a crying-laughing face', train: 'a train', cookie: 'a cookie', dinosaur: 'a dinosaur', monkey: 'a monkey', zzz: 'some zzz', icecube: 'The Ice Cube', pickleball: 'The Pickleball' };
    return { say: a.kind === 'icecube' ? `${me.name} awarded The Ice Cube to "${short(idea.title)}"` : `${me.name} slapped ${names[a.kind]} on "${short(idea.title)}"`, target: idea.id };
  },

  delSticker(S, me, a) {
    const st = need(S.stickers, a.id, 'sticker');
    S.stickers = S.stickers.filter(s => s !== st);
    return { say: `${me.name} peeled off a sticker`, target: st.ideaId };
  },

  band(S, me, a) {
    const p = need(S.people, a.personId, 'person');
    if (!BANDS.includes(a.kind)) throw new Oops('Pick what kind of time that is');
    const day = cleanDay(S, a.day);
    let start = Math.round(clamp(a.start, DAY_START, DAY_END - STEP, DAY_START) / STEP) * STEP;
    let end = Math.round(clamp(a.end, DAY_START + STEP, DAY_END, DAY_END) / STEP) * STEP;
    if (end <= start) end = Math.min(DAY_END, start + STEP);
    if (S.bands.length >= 400) throw new Oops('That is a lot of marked times. Clear some first.');
    // One person's marks of one kind never overlap: a new one swallows the ones it touches.
    for (const b of S.bands.filter(b => b.personId === p.id && b.day === day && b.kind === a.kind && b.start <= end && b.end >= start)) {
      start = Math.min(start, b.start); end = Math.max(end, b.end);
      S.bands = S.bands.filter(x => x !== b);
    }
    S.bands.push({ id: nid(S, 'b'), personId: p.id, day, start, end, kind: a.kind, note: text(a.note, 80) });
    const what = a.kind === 'needsParent' ? `${p.name} needs a parent` : a.kind === 'canSit' ? `${p.name} can watch kids` : `${p.name} is away`;
    return { say: `${me.name} marked ${dayName(day)} ${clock(start)} to ${clock(end)}: ${what}` };
  },

  delBand(S, me, a) {
    const b = need(S.bands, a.id, 'marked time');
    S.bands = S.bands.filter(x => x !== b);
    return { say: `${me.name} cleared a marked time on ${dayName(b.day)}` };
  },

  letter(S, me, a) {
    const l = need(S.letters, a.id, 'letter');
    l.x = Math.round(clamp(a.x, 0, 1, l.x) * 1000) / 1000;
    l.y = Math.round(clamp(a.y, 0, 1, l.y) * 1000) / 1000;
    l.rot = Math.round(clamp(a.rot, -15, 15, l.rot));
    return { say: `${me.name} moved a fridge letter` };
  },

  poke(S, me, a, now) {
    const slot = need(S.slots, a.slotId, 'time');
    const idea = need(S.ideas, slot.ideaId, 'idea');
    const to = need(S.people, a.to, 'person');
    if (to.id === me.id) throw new Oops('You cannot poke yourself');
    if (slot.votes[to.id]) throw new Oops(`${to.name} already voted`);
    const today = wallClock(now).day;
    // One poke per person, per plan, per day.
    if (S.pokes.some(p => p.by === me.id && p.to === to.id && p.ideaId === idea.id && p.day === today)) throw new Oops(`You already poked ${to.name} about that today`);
    S.pokes = S.pokes.filter(p => now - p.at < 4 * 86400e3);
    S.pokes.push({ id: nid(S, 'o'), by: me.id, to: to.id, slotId: slot.id, ideaId: idea.id, day: today, at: now, seen: false });
    return { say: `${me.name} poked ${to.name} about "${short(idea.title)}"`, target: idea.id };
  },

  pokeSeen(S, me) {
    for (const p of S.pokes) if (p.to === me.id) p.seen = true;
    return { quiet: true, bump: true };
  },

  council(S, me, a) {
    const picks = (Array.isArray(a.picks) ? a.picks : []).filter(id => typeof id === 'string' && byId(S.ideas, id)).slice(0, 7);
    if (!picks.length) throw new Oops('The Council did not pick anything');
    for (const id of picks) {
      let k = byId(S.kidPicks, id);
      if (!k) { k = { id, stars: 0 }; S.kidPicks.push(k); }
      k.stars = Math.min(99, k.stars + 1);
    }
    return { say: 'The Kid Council has spoken' };
  },

  leftover(S, me, a, now) {
    const slot = need(S.slots, a.slotId, 'plan');
    const idea = need(S.ideas, slot.ideaId, 'idea');
    if (!slot.locked) throw new Oops('Only plans that happened go in the fridge');
    S.leftovers = S.leftovers.filter(l => !(l.slotId === slot.id && l.by === me.id));
    S.leftovers.push({ id: nid(S, 'v'), slotId: slot.id, ideaId: idea.id, by: me.id, spoons: Math.round(clamp(a.spoons, 1, 5, 3)), text: text(a.text, 140), at: now });
    return { say: `${me.name} rated "${short(idea.title)}"`, target: idea.id };
  },
};
const NO_UNDO = ['join', 'addPerson', 'setMagnet', 'poke', 'council', 'undo', 'import'];

// ---------- what changed (for the log and for Undo) ----------

// touched and lastSeen move all the time and never matter to an undo.
const core = e => { if (!e) return null; const { touched, lastSeen, ...rest } = e; return rest; };
const sameThing = (a, b) => JSON.stringify(core(a)) === JSON.stringify(core(b));

function diff(A, B) {
  const before = {}, after = {};
  let n = 0;
  for (const c of COLLS) {
    const a = new Map((A[c] || []).map(x => [x.id, x])), b = new Map((B[c] || []).map(x => [x.id, x]));
    for (const id of new Set([...a.keys(), ...b.keys()])) {
      const x = a.get(id) || null, y = b.get(id) || null;
      if (sameThing(x, y)) continue;
      (before[c] = before[c] || {})[id] = x;
      (after[c] = after[c] || {})[id] = y;
      n++;
    }
  }
  return { before, after, n };
}

// Put back what a log row changed, if nothing it touched has changed since.
function undo(S, row, now) {
  const before = row.before || {}, after = (row.after && row.after.d) || {};
  for (const c of Object.keys(after)) {
    for (const [id, was] of Object.entries(after[c])) {
      if (!sameThing(byId(S[c] || [], id) || null, was)) throw new Oops('Something changed since then, so that one cannot be undone. Nothing was touched.', 409);
    }
  }
  for (const c of Object.keys(before)) {
    for (const [id, old] of Object.entries(before[c])) {
      const i = S[c].findIndex(x => x.id === id);
      if (old === null) { if (i >= 0) S[c].splice(i, 1); }
      else {
        const back = c === 'ideas' ? { ...old, touched: now } : c === 'people' && i >= 0 ? { ...old, lastSeen: S[c][i].lastSeen } : old;
        if (i >= 0) S[c][i] = back; else S[c].push(back);
      }
    }
  }
}

// ---------- storage ----------

async function withBoard(fn) {
  await schema();
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    let r = await db.query("SELECT state, version FROM ff_board WHERE id = 'main' FOR UPDATE");
    if (!r.rows.length) {
      await db.query("INSERT INTO ff_board (id, state) VALUES ('main', $1) ON CONFLICT (id) DO NOTHING", [JSON.stringify(blank())]);
      r = await db.query("SELECT state, version FROM ff_board WHERE id = 'main' FOR UPDATE");
    }
    const S = r.rows[0].state;
    let version = r.rows[0].version;
    // fn returns { body, save: 'bump' (everyone hears about it) | 'quiet' | undefined }
    const out = await fn(S, db);
    if (out.save) {
      if (out.save === 'bump') version++;
      await db.query("UPDATE ff_board SET state = $1, version = $2 WHERE id = 'main'", [JSON.stringify(S), version]);
    }
    await db.query('COMMIT');
    if (out.save === 'bump') shout(S, version);
    return { ...out.body, v: version, state: S };
  } catch (e) {
    await db.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { db.release(); }
}

const logRow = (db, who, verb, target, before, after) => db.query(
  'INSERT INTO ff_log (who, verb, target, before, after) VALUES ($1, $2, $3, $4, $5) RETURNING id',
  [who, verb, target || null, JSON.stringify(before), JSON.stringify(after)]).then(r => Number(r.rows[0].id));

// ---------- live updates ----------

const listeners = new Set();
const send = (res, ev, d) => { try { res.write(`event: ${ev}\ndata: ${d}\n\n`); } catch {} };
function shout(S, v) {
  if (!listeners.size) return;
  const d = JSON.stringify({ v, state: S, now: Date.now() });
  for (const res of listeners) send(res, 'state', d);
}
// Heroku drops a connection after 55 quiet seconds.
setInterval(() => { for (const res of listeners) { try { res.write(': still here\n\n'); } catch {} } }, 25e3).unref();

const tickets = new Map();
const newTicket = () => {
  const now = Date.now();
  for (const [k, exp] of tickets) if (exp < now) tickets.delete(k);
  const t = crypto.randomBytes(18).toString('hex');
  tickets.set(t, now + 30e3);
  return t;
};

// ---------- routes ----------

router.get('/check', (req, res) => res.json({ ok: true }));

router.get('/state', async (req, res) => {
  try {
    await schema();
    const v = Number(req.query.v) || 0;
    const r = await pool.query("SELECT version" + (v ? '' : ', state') + " FROM ff_board WHERE id = 'main'");
    if (!r.rows.length) { const made = await withBoard(() => ({})); return res.json({ v: made.v, state: made.state, now: Date.now() }); }
    if (v && v === r.rows[0].version) return res.json({ unchanged: true, v, now: Date.now() });
    const state = r.rows[0].state || (await pool.query("SELECT state FROM ff_board WHERE id = 'main'")).rows[0].state;
    res.json({ v: r.rows[0].version, state, now: Date.now() });
  } catch (e) { fail(res, e); }
});

router.post('/act', async (req, res) => {
  try {
    const b = req.body || {}, a = b.action || {}, now = Date.now();
    const type = String(a.type || '');
    if (type !== 'undo' && !Object.prototype.hasOwnProperty.call(ACTIONS, type)) throw new Oops('The fridge does not know how to do that');
    const whoKey = typeof b.who === 'string' ? b.who : clientIp(req);
    if (actions.over(whoKey)) throw new Oops('Slow down a little: that is 60 changes in a minute. Try again shortly.', 429);
    actions.add(whoKey);
    const out = await withBoard(async (S, db) => {
      const me = typeof b.who === 'string' ? byId(S.people, b.who) : null;
      if (!me && type !== 'join') throw new Oops('Say who is at the door first', 401, 'who');
      const was = JSON.parse(JSON.stringify(S));
      if (type === 'undo') {
        const id = String(a.logId || '');
        if (!/^\d{1,15}$/.test(id)) throw new Oops('Pick something to undo');
        const r = await db.query('SELECT id, verb, target, before, after, undone FROM ff_log WHERE id = $1 FOR UPDATE', [id]);
        const row = r.rows[0];
        if (!row || NO_UNDO.includes(row.verb)) throw new Oops('That one cannot be undone');
        if (row.undone) throw new Oops('That was already undone');
        undo(S, row, now);
        await db.query('UPDATE ff_log SET undone = true WHERE id = $1', [id]);
        const d = diff(was, S);
        const said = String((row.after && row.after.say) || 'a change');
        const logId = await logRow(db, me.id, 'undo', row.target, d.before, { say: `${me.name} undid: ${said}`, d: d.after });
        return { save: 'bump', body: { logId, out: {} } };
      }
      const r = ACTIONS[type](S, me, a, now) || {};
      if (r.quiet) return { save: r.bump ? 'bump' : 'quiet', body: { out: r.out || {} } };
      const d = diff(was, S);
      const logId = await logRow(db, me ? me.id : (r.out && r.out.me) || null, type, r.target, d.before, { say: r.say || type, d: d.after });
      return { save: 'bump', body: { logId, out: r.out || {}, canUndo: !NO_UNDO.includes(type) } };
    });
    res.json({ ...out, now: Date.now() });
  } catch (e) { fail(res, e); }
});

router.get('/log', async (req, res) => {
  try {
    await schema();
    const since = /^\d{1,15}$/.test(String(req.query.since || '')) ? String(req.query.since) : null;
    const r = await pool.query(
      `SELECT id, at, who, verb, target, after->>'say' AS say, undone FROM ff_log ${since ? 'WHERE id > $1' : ''} ORDER BY id DESC LIMIT ${since ? 300 : 60}`,
      since ? [since] : []);
    const last = await pool.query('SELECT COALESCE(MAX(id), 0) AS id FROM ff_log');
    res.json({
      last: Number(last.rows[0].id),
      log: r.rows.map(x => ({ id: Number(x.id), at: new Date(x.at).getTime(), who: x.who, verb: x.verb, target: x.target, say: x.say, undone: x.undone, canUndo: !x.undone && !NO_UNDO.includes(x.verb) })),
    });
  } catch (e) { fail(res, e); }
});

router.post('/ticket', (req, res) => res.json({ ticket: newTicket() }));

router.get('/live', async (req, res) => {
  const t = String(req.query.ticket || ''), exp = tickets.get(t);
  tickets.delete(t);
  if (!exp || exp < Date.now()) return res.status(401).json({ error: 'That ticket is used up' });
  if (listeners.size >= 200) return res.status(503).json({ error: 'Too many open doors' });
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' });
  res.write('retry: 3000\n\n');
  listeners.add(res);
  req.on('close', () => listeners.delete(res));
  // Say where the board is now, so a page that missed something knows to fetch it.
  try {
    await schema();
    const r = await pool.query("SELECT version FROM ff_board WHERE id = 'main'");
    send(res, 'hello', JSON.stringify({ v: r.rows.length ? r.rows[0].version : 0, now: Date.now() }));
  } catch (e) { console.error('[ff] live:', e.message); }
});

// Loads a starting board: { days, people: [{ name, kid }], ideas: [...], bands: [...] }, with people
// referred to by name and times as "HH:MM". Opening hours are { dayOfMonth: [open, close] | null }.
router.post('/import', async (req, res) => {
  try {
    const seed = req.body || {}, now = Date.now();
    const days = (Array.isArray(seed.days) ? seed.days : []).filter(d => /^\d{4}-\d\d-\d\d$/.test(d)).slice(0, 10);
    if (!days.length || !Array.isArray(seed.ideas)) throw new Oops('That does not look like a starting board');
    const out = await withBoard(async (S, db) => {
      if (S.ideas.length) throw new Oops('The fridge already has ideas on it, so nothing was loaded', 409);
      S.days = days;
      const person = (name, kid) => {
        const n = text(name, 24);
        if (!n) return null;
        let p = S.people.find(x => norm(x.name) === norm(n));
        if (!p) { p = { id: nid(S, 'p'), name: n, magnet: null, kid: !!kid, joined: false, lastSeen: 0 }; S.people.push(p); }
        return p.id;
      };
      for (const p of seed.people || []) person(p.name, p.kid);
      const ids = names => [...new Set((Array.isArray(names) ? names : []).map(n => person(n)).filter(Boolean))];
      const clockNow = wallClock(now);
      for (const x of seed.ideas.slice(0, 200)) {
        const title = text(x.title, 80);
        if (!title) continue;
        const type = TYPES.includes(x.type) ? x.type : 'outing';
        let hours = null;
        if (x.hours && typeof x.hours === 'object') {
          hours = {};
          for (const [k, v] of Object.entries(x.hours)) {
            const day = days.find(d => d === k || d.slice(8) === String(k).padStart(2, '0'));
            if (!day) continue;
            const open = v && hhmm(v[0]), close = v && hhmm(v[1]);
            hours[day] = v && isFinite(open) && isFinite(close) ? [open, close] : null;
          }
        }
        const idea = {
          id: nid(S, 'i'), title, type, icon: ICONS.includes(x.icon) ? x.icon : TYPE_ICON[type],
          place: text(x.place, 140), area: text(x.area, 40), link: x.link ? cleanLink(x.link) : '', outdoor: !!x.outdoor,
          minutes: cleanLen(x.minutes, DAY_START, 90), hours, hint: text(x.hint, 200), confirm: !!x.confirm,
          wants: ids(x.wants), suggestedFor: ids(x.suggestedFor), frozen: !!x.frozen, by: person(x.by), at: now, touched: now,
        };
        S.ideas.push(idea);
        for (const n of x.notes || []) {
          const t = text(n.text, 500);
          if (t) S.notes.push({ id: nid(S, 'n'), ideaId: idea.id, by: person(n.by), text: t, at: now });
        }
        for (const sl of x.slots || []) {
          const start = hhmm(sl.start);
          if (idea.frozen || !days.includes(sl.day) || !isFinite(start) || start < DAY_START || start > DAY_END - STEP) continue;
          // A time that has already gone by stays off the door; the idea waits in the drawer.
          if (sl.day < clockNow.day || (sl.day === clockNow.day && start <= clockNow.min)) continue;
          const slot = { id: nid(S, 's'), ideaId: idea.id, day: sl.day, start: Math.round(start / STEP) * STEP, minutes: 0, locked: false, votes: {}, by: idea.by };
          slot.minutes = cleanLen(sl.minutes, slot.start, idea.minutes);
          if (sl.placeholderTime) slot.placeholderTime = true;
          S.slots.push(slot);
        }
      }
      for (const b of seed.bands || []) {
        const pid = person(b.person), start = hhmm(b.start), end = hhmm(b.end);
        if (!pid || !days.includes(b.day) || !BANDS.includes(b.kind) || !isFinite(start) || !(end > start)) continue;
        S.bands.push({ id: nid(S, 'b'), personId: pid, day: b.day, start, end, kind: b.kind, note: text(b.note, 80) });
      }
      const w = seed.weather;
      if (w && isFinite(Number(w.lat)) && isFinite(Number(w.lon))) S.meta.weather = { lat: Number(w.lat), lon: Number(w.lon) };
      const logId = await logRow(db, null, 'import', null, {}, { say: 'The fridge was stocked' });
      return { save: 'bump', body: { logId, loaded: { people: S.people.length, ideas: S.ideas.length, slots: S.slots.length, bands: S.bands.length } } };
    });
    res.json({ ok: true, v: out.v, loaded: out.loaded });
  } catch (e) { fail(res, e); }
});

router.post('/wipe', async (req, res) => {
  try {
    const admin = process.env.ADMIN_KEY || '';
    if (!admin || !same(req.get('x-ff-admin') || '', admin)) throw new Oops('That needs the admin key', 403);
    await schema();
    await pool.query('DELETE FROM ff_log');
    await pool.query('DELETE FROM ff_board');
    const made = await withBoard(() => ({ save: 'bump', body: {} }));
    res.json({ ok: true, v: made.v });
  } catch (e) { fail(res, e); }
});

module.exports = router;
