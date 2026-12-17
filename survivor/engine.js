// Snuffed: the whole game as plain functions over one league object. No database, no clock, no
// randomness of its own: index.js loads a league, calls act() or tick(), and saves it back.
// engine.test.js plays whole seasons through these functions.
//
// A league moves lobby -> draft -> (open -> locked -> reveal) per episode -> done.
//   open     players set a lineup, cast parchments, make picks, place idols, play extra votes,
//            ask for a free agent, trade.
//   locked   the episode is airing: waivers ran, lineups and votes are frozen and shown to all.
//   reveal   the commissioner publishes the episode's results; points, items and boots follow.
// The last lock and the last reveal can each be undone from a snapshot taken at the time.

'use strict';
const { getSeason } = require('./seasons');

const POINTS = {
  survive: 2, snuffed: -3, quit: -5, merge: 3, tribeImmunity: 1, immunity: 5, reward: 2, found: 2,
  idolPlayed: 4, advPlayed: 2, sitd: 1, sitdSafe: 4, fire: 4, finalist: 5, winner: 15,
  parchment: 1, immunityPick: 4, prop: 2, duelWin: 4, duelTie: 2,
  winnerPickMax: 25, winnerPickStep: 2, winnerPickMin: 5,
};
const BASE_VOTES = 10, EXTRA_VOTES = 5, IDOLS_EXPIRE_AT = 5, MAX_PLAYERS = 20, MAX_WANT = 3;
const BALANCE = { draft: { roster: 2, votes: 1 }, balanced: { roster: 1, votes: 1 }, vote: { roster: 1, votes: 2 } };
const PROPS = [
  { id: 'played', text: 'An idol or advantage is played at tribal council' },
  { id: 'found', text: 'Someone finds an idol or advantage' },
];
const REACTS = ['🔥', '😂', '😱', '👏', '💀'];
const HOWS = ['voted', 'twist', 'quit', 'medevac', 'fire'];   // twist: sent home at tribal without a vote (a coin flip, rocks)
const atTribal = o => o.how === 'voted' || o.how === 'twist';
// What a snapshot holds: everything a lock or a reveal can change, and nothing about who the players are.
const SNAP_KEYS = ['phase', 'week', 'rosters', 'lineups', 'items', 'pendingPicks', 'claims', 'trades', 'votes',
  'locked', 'episodes', 'out', 'tribeOf', 'winners', 'lockAt', 'merged', 'waiverLog'];

class GameError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }
const bad = (m, s) => { throw new GameError(m, s); };
const clone = o => JSON.parse(JSON.stringify(o));
const uniq = a => [...new Set(a)];
const isInt = n => Number.isInteger(n);
const text = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

// ---------- setup ----------

// A custom cast is typed one castaway a line: "Name, Tribe".
function parseCast(raw) {
  const cast = [], tribes = {}, seen = new Set();
  const colors = ['#e2622b', '#2f8fd6', '#3f9b5b', '#c9a227', '#c0497b', '#7f8c99'];
  for (const line of String(raw || '').split(/\r?\n/)) {
    const [n, t] = line.split(',').map(s => text(s, 40));
    if (!n) continue;
    let id = n.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'c';
    while (seen.has(id)) id += '-2';
    seen.add(id);
    const tribe = t || 'Castaways';
    if (!tribes[tribe]) tribes[tribe] = colors[Object.keys(tribes).length % colors.length];
    cast.push({ id, name: n, tribe });
  }
  if (cast.length < 6) bad('List at least 6 castaways, one a line, as "Name, Tribe"');
  if (cast.length > 30) bad('That is more than 30 castaways');
  return { cast, tribes };
}

function newLeague({ code, name, seasonId, customCast, now }) {
  let cast, tribes, seasonName;
  if (seasonId === 'custom') {
    ({ cast, tribes } = parseCast(customCast));
    seasonName = 'Custom season';
  } else {
    const s = getSeason(seasonId);
    if (!s) bad('Unknown season');
    cast = clone(s.cast); tribes = clone(s.tribes); seasonName = s.name;
  }
  const S = {
    v: 1, code, name: text(name, 40) || 'Snuffed league', seasonId, seasonName, createdAt: now,
    settings: { rosterSize: 4, copies: 0, draftSecs: 60, balance: 'balanced' },
    cast, tribes, players: [], phase: 'lobby', week: 0, seq: 0,
    draft: null, rosters: {}, lineups: {}, items: [], pendingPicks: [], claims: {}, trades: [],
    votes: {}, locked: {}, episodes: {}, drafts: {}, out: {}, tribeOf: {}, winners: {},
    lockAt: null, merged: false, waiverLog: [], feed: [], snaps: null,
  };
  for (const c of cast) S.tribeOf[c.id] = c.tribe;
  return S;
}

function addPlayer(S, { name, pinHash, salt, token, now }) {
  if (S.phase !== 'lobby') bad('This league has already drafted. Ask the commissioner for your name and PIN.');
  if (S.players.length >= MAX_PLAYERS) bad(`This league is full (${MAX_PLAYERS} players)`);
  const n = text(name, 20);
  if (n.length < 2) bad('Write a name of 2 letters or more');
  if (findPlayerByName(S, n)) bad('That name is taken in this league');
  S.playerSeq = (S.playerSeq || 0) + 1;
  const p = { id: 'p' + S.playerSeq, name: n, pinHash, salt, token, joinedAt: now, commish: S.players.length === 0 };
  S.players.push(p);
  post(S, now, 'sys', `${p.name} joined the league`);
  return p;
}
const findPlayerByName = (S, name) => S.players.find(p => p.name.toLowerCase() === text(name, 20).toLowerCase());
const player = (S, pid) => S.players.find(p => p.id === pid);
const pname = (S, pid) => (player(S, pid) || {}).name || 'Someone';
const castOf = (S, cid) => S.cast.find(c => c.id === cid);
const cname = (S, cid) => (castOf(S, cid) || {}).name || cid;
const alive = (S, cid) => !!castOf(S, cid) && S.out[cid] == null;
const aliveCast = S => S.cast.filter(c => S.out[c.id] == null).map(c => c.id);

const starterCount = S => Math.max(1, S.settings.rosterSize - 1);
// How many teams may hold the same castaway. 0 in the settings means: as few as leaves a couple of free agents.
function copies(S, n = S.players.length) {
  if (S.draft && S.draft.copies) return S.draft.copies;
  return S.settings.copies || Math.max(1, Math.ceil((n * S.settings.rosterSize + 2) / S.cast.length));
}
const owners = (S, cid) => S.players.filter(p => (S.rosters[p.id] || []).includes(cid)).map(p => p.id);
const freeCopies = (S, cid) => Math.max(0, copies(S) - owners(S, cid).length);
// Free agents as one player sees them: still in the game, a copy free, not already theirs.
const freeAgentsFor = (S, pid) => aliveCast(S).filter(c => freeCopies(S, c) > 0 && !(S.rosters[pid] || []).includes(c));

function post(S, now, kind, msg, extra) {
  S.feed.push({ id: 'f' + (++S.seq), t: now, kind, text: msg, ...(extra || {}) });
  if (S.feed.length > 250) S.feed.splice(0, S.feed.length - 250);
}

// ---------- lineups ----------

function cleanLineup(S, pid) {
  const roster = (S.rosters[pid] || []).filter(c => alive(S, c));
  const L = S.lineups[pid] || { starters: [], captain: null };
  const starters = uniq(L.starters.filter(c => roster.includes(c))).slice(0, starterCount(S));
  return { starters, captain: starters.includes(L.captain) ? L.captain : null };
}
function fixLineup(S, pid) { return S.lineups[pid] = cleanLineup(S, pid); }
// At the lock an unfilled lineup is completed, so nobody loses a week to forgetting.
function fillLineup(S, pid) {
  const L = fixLineup(S, pid);
  for (const c of S.rosters[pid] || []) {
    if (L.starters.length >= starterCount(S)) break;
    if (alive(S, c) && !L.starters.includes(c)) L.starters.push(c);
  }
  if (!L.captain && L.starters.length) L.captain = L.starters[0];
  return L;
}

// ---------- parchments ----------

const liveItems = (S, pid, kind) => S.items.filter(i => i.owner === pid && !i.spent && (!kind || i.kind === kind));
function voteCap(S, pid) {
  return BASE_VOTES + EXTRA_VOTES * liveItems(S, pid, 'extra').filter(i => i.playEp === S.week).length;
}
// Over the limit (an extra vote was taken back): parchments come off the smallest piles first.
function trimVotes(boot, cap) {
  let sum = Object.values(boot).reduce((a, b) => a + b, 0);
  while (sum > cap) {
    const k = Object.keys(boot).sort((a, b) => boot[a] - boot[b] || (a < b ? 1 : -1))[0];
    boot[k]--; sum--;
    if (boot[k] <= 0) delete boot[k];
  }
  return boot;
}
function myVote(S, pid) {
  const W = S.votes[S.week] || (S.votes[S.week] = {});
  return W[pid] || (W[pid] = { boot: {}, imm: null, props: PROPS.map(() => null) });
}
function immunityOpen(S) {
  const season = getSeason(S.seasonId);
  const seeded = season && season.episodes[S.week];
  const entered = S.drafts[S.week];
  if (entered) return entered.immunity.length > 0 || S.merged;
  return seeded ? (seeded.immunity || []).length > 0 : S.merged;
}

// ---------- duels ----------

// Round robin by the circle method over the draft order; with an odd count one player a week
// faces "the field", the league's median score.
function duelPairs(S, ep) {
  const ids = S.draft ? [...S.draft.order] : S.players.map(p => p.id);
  if (ids.length < 2) return [];
  if (ids.length % 2) ids.push(null);
  const n = ids.length, r = (ep - 1) % (n - 1);
  const rot = [ids[0], ...ids.slice(1).map((_, i) => ids[1 + ((i + n - 1 - r) % (n - 1))])];
  const pairs = [];
  for (let i = 0; i < n / 2; i++) pairs.push([rot[i], rot[n - 1 - i]]);
  return pairs;
}
function duelOpponent(S, ep, pid) {
  for (const [a, b] of duelPairs(S, ep)) { if (a === pid) return b || 'field'; if (b === pid) return a || 'field'; }
  return null;
}

// ---------- scoring (pure; recomputed on every read) ----------

function normalizeResults(S, raw, { strict } = {}) {
  const ids = a => uniq((Array.isArray(a) ? a : []).map(String).filter(c => castOf(S, c)));
  const R = {
    title: text(raw.title, 80),
    out: [], immunity: ids(raw.immunity), reward: ids(raw.reward), found: [], played: [], sitd: [],
    fire: ids(raw.fire), merge: !!raw.merge, mergeTribe: text(raw.mergeTribe, 24), tribes: {},
    tribeImmunity: uniq((Array.isArray(raw.tribeImmunity) ? raw.tribeImmunity : []).map(t => text(t, 24)).filter(Boolean)), safe: [],
    finale: !!raw.finale, finalists: ids(raw.finalists), winner: castOf(S, raw.winner) ? String(raw.winner) : null,
  };
  for (const o of Array.isArray(raw.out) ? raw.out : []) {
    const id = String(o && o.id);
    if (castOf(S, id) && !R.out.some(x => x.id === id)) R.out.push({ id, how: HOWS.includes(o.how) ? o.how : 'voted' });
  }
  for (const f of Array.isArray(raw.found) ? raw.found : []) if (f && castOf(S, f.id)) R.found.push({ id: String(f.id), kind: f.kind === 'idol' ? 'idol' : 'adv' });
  for (const f of Array.isArray(raw.played) ? raw.played : []) if (f && castOf(S, f.id)) R.played.push({ id: String(f.id), kind: f.kind === 'idol' ? 'idol' : 'adv' });
  for (const f of Array.isArray(raw.sitd) ? raw.sitd : []) if (f && castOf(S, f.id)) R.sitd.push({ id: String(f.id), safe: !!f.safe });
  for (const [c, t] of Object.entries(raw.tribes || {})) if (castOf(S, c) && text(t, 24)) R.tribes[c] = text(t, 24);
  // tribe immunity is entered by tribe and scored by castaway, on the tribes as this episode leaves them
  R.safe = aliveCast(S).filter(c => !R.out.some(o => o.id === c) && R.tribeImmunity.includes(R.tribes[c] || S.tribeOf[c]));
  if (R.finale) {
    if (!R.winner) bad('A finale needs a winner');
    if (!R.finalists.includes(R.winner)) R.finalists.push(R.winner);
  } else { R.finalists = []; R.winner = null; }
  if (strict) {
    const gone = [...R.out.map(o => o.id), ...R.immunity, ...R.reward, ...R.fire, ...R.finalists,
      ...R.found.map(f => f.id), ...R.played.map(f => f.id), ...R.sitd.map(f => f.id)].find(c => !alive(S, c));
    if (gone) bad(`${cname(S, gone)} is already out of the game`);
    if (R.finale) {
      const lost = R.out.find(o => R.finalists.includes(o.id));
      if (lost) bad(`${cname(S, lost.id)} cannot be both out and a finalist`);
      const left = aliveCast(S).filter(c => !R.out.some(o => o.id === c));
      const stray = left.find(c => !R.finalists.includes(c));
      if (stray) bad(`A finale ends the game: ${cname(S, stray)} is neither out nor a finalist`);
    } else if (aliveCast(S).length - R.out.length < 2) bad('That leaves fewer than two castaways: mark this episode as the finale');
  }
  return R;
}

// One castaway's lines for one episode: [{ k, pts }]. protectedByIdol drops the snuffed penalty.
function castLines(R, cid, protectedByIdol) {
  const L = [], add = (k, n = 1) => { for (let i = 0; i < n; i++) L.push({ k, pts: POINTS[k] }); };
  const o = R.out.find(x => x.id === cid);
  if (o) {
    if (atTribal(o) && !protectedByIdol) add('snuffed');
    if (o.how === 'quit') add('quit');
  } else if (R.finale) {
    if (R.finalists.includes(cid)) add('finalist');
    if (R.winner === cid) add('winner');
  } else add('survive');
  if (R.merge && !o) add('merge');
  if (R.safe.includes(cid)) add('tribeImmunity');
  if (R.immunity.includes(cid)) add('immunity');
  if (R.reward.includes(cid)) add('reward');
  add('found', R.found.filter(f => f.id === cid).length);
  add('idolPlayed', R.played.filter(f => f.id === cid && f.kind === 'idol').length);
  add('advPlayed', R.played.filter(f => f.id === cid && f.kind === 'adv').length);
  for (const s of R.sitd.filter(f => f.id === cid)) { add('sitd'); if (s.safe) add('sitdSafe'); }
  if (R.fire.includes(cid)) add('fire');
  return L;
}
const propAnswers = R => [R.played.length > 0, R.found.length > 0];
const paysParchments = o => atTribal(o) || o.how === 'fire';
const winnerPickValue = ep => Math.max(POINTS.winnerPickMin, POINTS.winnerPickMax - POINTS.winnerPickStep * (ep - 1));

function scoreEpisode(S, ep) {
  const R = S.episodes[ep], K = S.locked[ep], mult = BALANCE[S.settings.balance] || BALANCE.balanced;
  const out = {};
  for (const p of S.players) {
    const L = (K.lineups[p.id]) || { starters: [], captain: null };
    const shield = (K.idols[p.id] || []).map(i => i.on);
    const lines = [];
    let roster = 0;
    for (const c of L.starters) {
      const m = (c === L.captain ? 2 : 1) * mult.roster;
      for (const l of castLines(R, c, shield.includes(c))) { lines.push({ cast: c, k: l.k, pts: l.pts * m }); roster += l.pts * m; }
    }
    const V = (K.votes[p.id]) || { boot: {}, imm: null, props: [] };
    let votes = 0;
    for (const o of R.out.filter(paysParchments)) {
      const n = V.boot[o.id] || 0;
      if (n) { lines.push({ cast: o.id, k: 'parchment', n, pts: n * POINTS.parchment * mult.votes }); votes += n * POINTS.parchment * mult.votes; }
    }
    if (V.imm && R.immunity.includes(V.imm)) { lines.push({ cast: V.imm, k: 'immunityPick', pts: POINTS.immunityPick * mult.votes }); votes += POINTS.immunityPick * mult.votes; }
    propAnswers(R).forEach((ans, i) => {
      if (V.props[i] === ans) { lines.push({ k: 'prop', prop: i, pts: POINTS.prop * mult.votes }); votes += POINTS.prop * mult.votes; }
    });
    out[p.id] = { roster, votes, duel: 0, week: roster + votes, lines, opp: null, result: null };
  }
  const weeks = S.players.map(p => out[p.id].week).sort((a, b) => a - b);
  const median = weeks.length ? (weeks[Math.floor((weeks.length - 1) / 2)] + weeks[Math.ceil((weeks.length - 1) / 2)]) / 2 : 0;
  for (const [a, b] of duelPairs(S, ep)) {
    const A = a && out[a], B = b && out[b];
    const sa = A ? A.week : median, sb = B ? B.week : median;
    const give = (X, mine, theirs, opp) => {
      if (!X) return;
      X.opp = opp; X.oppScore = theirs;
      X.result = mine > theirs ? 'win' : mine < theirs ? 'loss' : 'tie';
      X.duel = X.result === 'win' ? POINTS.duelWin : X.result === 'tie' ? POINTS.duelTie : 0;
    };
    give(A, sa, sb, b || 'field'); give(B, sb, sa, a || 'field');
  }
  for (const p of S.players) out[p.id].total = out[p.id].week + out[p.id].duel;
  return out;
}

function computeScores(S) {
  const eps = {}, totals = {};
  for (const p of S.players) totals[p.id] = { roster: 0, votes: 0, duel: 0, winner: 0, total: 0, wins: 0, losses: 0, ties: 0 };
  const revealed = Object.keys(S.episodes).map(Number).sort((a, b) => a - b);
  let champion = null;
  for (const ep of revealed) {
    const E = eps[ep] = scoreEpisode(S, ep);
    for (const p of S.players) {
      const t = totals[p.id], e = E[p.id];
      t.roster += e.roster; t.votes += e.votes; t.duel += e.duel;
      if (e.result === 'win') t.wins++; else if (e.result === 'loss') t.losses++; else if (e.result === 'tie') t.ties++;
    }
    if (S.episodes[ep].finale) champion = S.episodes[ep].winner;
  }
  for (const p of S.players) {
    const t = totals[p.id], w = S.winners[p.id];
    if (champion && w && w.cast === champion) t.winner = winnerPickValue(w.ep);
    t.total = t.roster + t.votes + t.duel + t.winner;
  }
  const draftPos = pid => (S.draft ? S.draft.order.indexOf(pid) : S.players.findIndex(p => p.id === pid));
  const order = S.players.map(p => p.id).sort((a, b) =>
    // level on points: more from calls, then more duels won, then whoever drafted later
    totals[b].total - totals[a].total || totals[b].votes - totals[a].votes || totals[b].wins - totals[a].wins || draftPos(b) - draftPos(a));
  return { eps, totals, order };
}

// ---------- the draft ----------

function draftTurn(S) {
  const D = S.draft, n = D.order.length, i = D.picks.length;
  if (i >= D.total) return null;
  const round = Math.floor(i / n), pos = i % n;
  return { pid: D.order[round % 2 ? n - 1 - pos : pos], round: round + 1, pick: i + 1 };
}
const draftable = (S, pid) => S.cast.map(c => c.id).filter(c => owners(S, c).length < S.draft.copies && !(S.rosters[pid] || []).includes(c));

function draftPick(S, pid, cid, now, auto) {
  const turn = draftTurn(S);
  if (!turn || turn.pid !== pid) bad('It is not your pick');
  if (!draftable(S, pid).includes(cid)) bad('That castaway is not available to you');
  S.rosters[pid].push(cid);
  S.draft.picks.push({ pid, cast: cid, auto: !!auto, at: now });
  S.draft.pickStartedAt = now;
  if (!draftTurn(S)) {
    S.phase = 'open'; S.week = 1;
    for (const p of S.players) fillLineup(S, p.id);
    post(S, now, 'sys', 'The draft is done. Set your lineup and cast your parchments for episode 1.');
  }
}

// ---------- lock, reveal, undo ----------

const snapshot = S => { const o = {}; for (const k of SNAP_KEYS) o[k] = clone(S[k]); o.seq = S.seq; return o; };
function restore(S, snap, now, note) {
  for (const k of SNAP_KEYS) S[k] = clone(snap[k]);
  S.feed = S.feed.filter(f => f.kind === 'chat' || Number(f.id.slice(1)) <= snap.seq);
  post(S, now, 'sys', note);
}

function runWaivers(S, now) {
  const { totals } = computeScores(S);
  const pos = pid => S.draft.order.indexOf(pid);
  const queue = S.players.map(p => p.id).filter(pid => S.claims[pid])
    .sort((a, b) => totals[a].total - totals[b].total || pos(b) - pos(a));
  const log = [];
  for (const pid of queue) {
    const C = S.claims[pid], roster = S.rosters[pid];
    const drop = C.drop && roster.includes(C.drop) ? C.drop : null;
    if (roster.length >= S.settings.rosterSize && !drop) { log.push({ pid, ok: false, why: 'roster full' }); continue; }
    const got = C.want.find(c => freeAgentsFor(S, pid).includes(c));
    if (!got) { log.push({ pid, ok: false, why: 'taken' }); continue; }
    if (drop) removeFromRoster(S, pid, drop);
    S.rosters[pid].push(got);
    log.push({ pid, ok: true, cast: got, drop });
    post(S, now, 'sys', `${pname(S, pid)} picked up ${cname(S, got)}${drop ? ` and dropped ${cname(S, drop)}` : ''}`);
  }
  S.claims = {};
  S.waiverLog = log;
}

function removeFromRoster(S, pid, cid) {
  S.rosters[pid] = S.rosters[pid].filter(c => c !== cid);
  for (const i of S.items) if (i.owner === pid && i.on === cid && !i.spent) i.on = null;
  fixLineup(S, pid);
}
// A trade is void once anything in it has moved or left the game.
function voidStaleTrades(S) {
  for (const t of S.trades) {
    if (t.status === 'pending' && tradeProblem(S, t)) t.status = 'void';
  }
}

function lock(S, now) {
  if (S.phase !== 'open') bad('There is nothing to lock');
  const pre = snapshot(S);
  runWaivers(S, now);
  const K = { lineups: {}, idols: {}, votes: {}, caps: {}, extras: {} };
  for (const p of S.players) {
    K.lineups[p.id] = clone(fillLineup(S, p.id));
    K.idols[p.id] = liveItems(S, p.id, 'idol').filter(i => i.on && S.rosters[p.id].includes(i.on)).map(i => ({ item: i.id, on: i.on }));
    const cap = voteCap(S, p.id), V = myVote(S, p.id);
    trimVotes(V.boot, cap);
    K.caps[p.id] = cap;
    const played = liveItems(S, p.id, 'extra').filter(i => i.playEp === S.week);
    K.extras[p.id] = played.length;
    for (const i of played) i.spent = { ep: S.week, how: 'played' };
    K.votes[p.id] = clone(V);
  }
  S.locked[S.week] = K;
  S.phase = 'locked'; S.lockAt = null;
  for (const t of S.trades) if (t.status === 'pending') t.status = 'void';
  post(S, now, 'sys', `Episode ${S.week} is locked. The parchments are in the urn. I'll go tally the votes.`);
  S.snaps = { ep: S.week, pre, post: snapshot(S) };
}

function reveal(S, now) {
  if (S.phase !== 'locked') bad('Lock the episode before revealing it');
  const ep = S.week, season = getSeason(S.seasonId);
  const raw = S.drafts[ep] || (season && season.episodes[ep]);
  if (!raw) bad('Enter this episode\'s results first');
  const R = normalizeResults(S, raw, { strict: true });
  const K = S.locked[ep];
  S.episodes[ep] = R;
  delete S.drafts[ep];

  const names = R.out.map(o => cname(S, o.id));
  post(S, now, 'sys', R.finale
    ? `The finale is in. ${cname(S, R.winner)} is the Sole Survivor.`
    : `Episode ${ep} is in. ${names.length ? `${R.out.every(o => o.how === 'voted') ? 'The tribe has spoken: ' : ''}${names.join(' and ')} ${names.length > 1 ? 'are' : 'is'} out of the game.` : 'Nobody went home.'}`, { ep });

  // idols first, while the rosters still hold the people they protect
  for (const p of S.players) for (const h of K.idols[p.id] || []) {
    const item = S.items.find(i => i.id === h.item), o = R.out.find(x => x.id === h.on);
    if (!item || item.spent || !o) continue;
    if (atTribal(o)) {
      item.spent = { ep, how: 'hit', on: h.on };
      S.pendingPicks.push({ pid: p.id, ep, lost: h.on });
      post(S, now, 'sys', `${p.name}'s idol was on ${cname(S, h.on)}. ${p.name} picks a replacement.`, { ep });
    } else item.on = null;
  }
  for (const o of R.out) {
    S.out[o.id] = ep;
    for (const p of S.players) if (S.rosters[p.id].includes(o.id)) removeFromRoster(S, p.id, o.id);
  }
  for (const [c, t] of Object.entries(R.tribes)) S.tribeOf[c] = t;
  if (R.merge) {
    S.merged = true;
    if (R.mergeTribe) { for (const c of aliveCast(S)) S.tribeOf[c] = R.mergeTribe; if (!S.tribes[R.mergeTribe]) S.tribes[R.mergeTribe] = '#d9a441'; }
  }
  if (R.immunity.length) S.merged = true;

  // a starter who finds something brings the same thing home to their fantasy owner
  for (const f of R.found) for (const p of S.players) {
    if (!K.lineups[p.id].starters.includes(f.id)) continue;
    const kind = f.kind === 'idol' ? 'idol' : 'extra';
    S.items.push({ id: 'i' + (++S.seq), kind, owner: p.id, on: null, playEp: null, from: { ep, cast: f.id }, spent: null });
    post(S, now, 'sys', `${cname(S, f.id)} found ${f.kind === 'idol' ? 'an idol' : 'an advantage'}, so ${p.name} gets ${kind === 'idol' ? 'an idol' : 'an extra vote'}.`, { ep });
  }
  const E = scoreEpisode(S, ep);
  if (!R.finale && S.players.length >= 3) {
    const low = Math.min(...S.players.map(p => E[p.id].week));
    const lows = S.players.filter(p => E[p.id].week === low);
    if (lows.length < S.players.length) for (const p of lows) {
      S.items.push({ id: 'i' + (++S.seq), kind: 'extra', owner: p.id, on: null, playEp: null, from: { ep, journey: true }, spent: null });
      post(S, now, 'sys', `${p.name} had the week's lowest score, went on a journey and came back with an extra vote.`, { ep });
    }
  }
  const left = aliveCast(S).length;
  if (left <= IDOLS_EXPIRE_AT || R.finale) {
    let any = false;
    for (const i of S.items) if (i.kind === 'idol' && !i.spent) { i.spent = { ep, how: 'expired' }; any = true; }
    if (any && !R.finale) post(S, now, 'sys', `${left} castaways are left: every idol has expired.`, { ep });
  }
  voidStaleTrades(S);
  S.claims = {};
  if (R.finale) {
    S.phase = 'done';
    S.pendingPicks = [];
    const { order, totals } = computeScores(S);
    post(S, now, 'sys', `${pname(S, order[0])} wins the league with ${totals[order[0]].total} points.`, { ep });
  } else { S.phase = 'open'; S.week = ep + 1; }
  if (S.snaps) S.snaps.revealed = true;
}

// ---------- trades ----------

function tradeProblem(S, t) {
  for (const [side, other, pack] of [[t.from, t.to, t.give], [t.to, t.from, t.get]]) {
    for (const c of pack.cast) {
      if (!alive(S, c) || !S.rosters[side].includes(c)) return `${pname(S, side)} no longer has ${cname(S, c)}`;
      if (S.rosters[other].includes(c)) return `${pname(S, other)} already has ${cname(S, c)}`;
    }
    for (const id of pack.items) {
      const i = S.items.find(x => x.id === id);
      if (!i || i.owner !== side || i.spent) return `${pname(S, side)} no longer has that item`;
    }
  }
  const size = (pid, lose, gain) => S.rosters[pid].length - lose.length + gain.length;
  if (size(t.from, t.give.cast, t.get.cast) > S.settings.rosterSize) return `${pname(S, t.from)} would have too many castaways`;
  if (size(t.to, t.get.cast, t.give.cast) > S.settings.rosterSize) return `${pname(S, t.to)} would have too many castaways`;
  return null;
}
function describePack(S, pack) {
  const parts = pack.cast.map(c => cname(S, c));
  for (const id of pack.items) { const i = S.items.find(x => x.id === id); parts.push(i && i.kind === 'idol' ? 'an idol' : 'an extra vote'); }
  return parts.length ? parts.join(', ') : 'nothing';
}
function executeTrade(S, t, now) {
  const move = (from, to, pack) => {
    for (const c of pack.cast) { removeFromRoster(S, from, c); }
    for (const id of pack.items) { const i = S.items.find(x => x.id === id); i.owner = to; i.on = null; i.playEp = null; }
    return () => { for (const c of pack.cast) S.rosters[to].push(c); };
  };
  const a = move(t.from, t.to, t.give), b = move(t.to, t.from, t.get);
  a(); b();
  for (const pid of [t.from, t.to]) { fixLineup(S, pid); trimVotes(myVote(S, pid).boot, voteCap(S, pid)); }
  t.status = 'accepted'; t.doneAt = now;
  post(S, now, 'sys', `Trade: ${pname(S, t.from)} sends ${describePack(S, t.give)} to ${pname(S, t.to)} for ${describePack(S, t.get)}.`);
  voidStaleTrades(S);
}

// ---------- actions ----------

function cleanPack(S, raw) {
  const r = raw || {};
  return {
    cast: uniq((Array.isArray(r.cast) ? r.cast : []).map(String)).slice(0, 8),
    items: uniq((Array.isArray(r.items) ? r.items : []).map(String)).slice(0, 8),
  };
}

const ACTIONS = {
  // commissioner, before the draft
  settings(S, me, a) {
    needCommish(me); if (S.phase !== 'lobby') bad('Settings are fixed once the draft starts');
    const s = S.settings;
    if (a.name !== undefined) S.name = text(a.name, 40) || S.name;
    if (a.rosterSize !== undefined) { if (!isInt(a.rosterSize) || a.rosterSize < 2 || a.rosterSize > 6) bad('Roster size is 2 to 6'); s.rosterSize = a.rosterSize; }
    if (a.copies !== undefined) { if (!isInt(a.copies) || a.copies < 0 || a.copies > 6) bad('Sharing is 0 (automatic) to 6'); s.copies = a.copies; }
    if (a.draftSecs !== undefined) { if (![0, 30, 60, 90, 120].includes(a.draftSecs)) bad('Pick clock is off, 30, 60, 90 or 120 seconds'); s.draftSecs = a.draftSecs; }
    if (a.balance !== undefined) { if (!BALANCE[a.balance]) bad('Unknown scoring balance'); s.balance = a.balance; }
  },
  kick(S, me, a, ctx) {
    needCommish(me); if (S.phase !== 'lobby') bad('Players can only be removed before the draft');
    const p = player(S, a.pid);
    if (!p || p.id === me.id) bad('Pick another player');
    S.players = S.players.filter(x => x.id !== p.id);
    post(S, ctx.now, 'sys', `${p.name} was removed from the league`);
  },
  'draft.start'(S, me, a, ctx) {
    needCommish(me); if (S.phase !== 'lobby') bad('The draft has already started');
    const n = S.players.length;
    if (n < 2) bad('A league needs at least 2 players');
    const k = copies(S, n);
    if (n * S.settings.rosterSize > k * S.cast.length) bad(`Not enough castaways: ${n} teams of ${S.settings.rosterSize} need more sharing or smaller rosters`);
    const order = S.players.map(p => p.id);
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(ctx.rng() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    S.draft = { order, picks: [], total: n * S.settings.rosterSize, copies: k, startedAt: ctx.now, pickStartedAt: ctx.now };
    for (const p of S.players) { S.rosters[p.id] = []; S.lineups[p.id] = { starters: [], captain: null }; }
    S.phase = 'draft';
    post(S, ctx.now, 'sys', `The draft is on. ${pname(S, order[0])} picks first.`);
  },
  'draft.pick'(S, me, a, ctx) {
    if (S.phase !== 'draft') bad('The draft is not running');
    draftPick(S, me.id, String(a.cast), ctx.now, false);
  },

  // every week
  lineup(S, me, a) {
    needOpen(S);
    const roster = S.rosters[me.id].filter(c => alive(S, c));
    const st = uniq((Array.isArray(a.starters) ? a.starters : []).map(String));
    if (st.some(c => !roster.includes(c))) bad('You can only start castaways on your roster');
    if (st.length > starterCount(S)) bad(`You can start ${starterCount(S)}`);
    const cap = a.captain == null ? null : String(a.captain);
    if (cap && !st.includes(cap)) bad('Your captain has to be a starter');
    S.lineups[me.id] = { starters: st, captain: cap };
  },
  vote(S, me, a) {
    needOpen(S);
    const V = myVote(S, me.id);
    if (a.boot !== undefined) {
      const boot = {};
      let sum = 0;
      for (const [c, n] of Object.entries(a.boot || {})) {
        if (!isInt(n) || n < 0) bad('Parchments are whole numbers');
        if (n === 0) continue;
        if (!alive(S, c)) bad(`${cname(S, c)} is not in the game`);
        boot[c] = n; sum += n;
      }
      if (sum > voteCap(S, me.id)) bad(`You have ${voteCap(S, me.id)} parchments this week`);
      V.boot = boot;
    }
    if (a.imm !== undefined) {
      if (a.imm !== null && !alive(S, String(a.imm))) bad('Pick a castaway who is still in the game');
      if (a.imm !== null && !immunityOpen(S)) bad('There is no individual immunity pick this week');
      V.imm = a.imm === null ? null : String(a.imm);
    }
    if (a.props !== undefined) {
      if (!Array.isArray(a.props) || a.props.length !== PROPS.length || a.props.some(x => x !== true && x !== false && x !== null)) bad('Answer yes or no');
      V.props = a.props;
    }
  },
  winner(S, me, a) {
    needOpen(S);
    if (a.cast === null) { delete S.winners[me.id]; return; }
    const c = String(a.cast);
    if (!alive(S, c)) bad('Pick a castaway who is still in the game');
    if (S.winners[me.id] && S.winners[me.id].cast === c) return;
    S.winners[me.id] = { cast: c, ep: S.week };
  },
  'idol.place'(S, me, a) {
    needOpen(S);
    const i = liveItems(S, me.id, 'idol').find(x => x.id === a.item);
    if (!i) bad('You do not hold that idol');
    if (a.on === null) { i.on = null; return; }
    const c = String(a.on);
    if (!S.rosters[me.id].includes(c) || !alive(S, c)) bad('An idol protects a castaway on your roster');
    if (liveItems(S, me.id, 'idol').some(x => x.id !== i.id && x.on === c)) bad('That castaway already has an idol');
    i.on = c;
  },
  'extra.play'(S, me, a) {
    needOpen(S);
    const i = liveItems(S, me.id, 'extra').find(x => x.id === a.item);
    if (!i) bad('You do not hold that extra vote');
    i.playEp = a.on ? S.week : null;
    trimVotes(myVote(S, me.id).boot, voteCap(S, me.id));
  },
  claim(S, me, a) {
    needOpen(S);
    if (a.want === null) { delete S.claims[me.id]; return; }
    const want = uniq((Array.isArray(a.want) ? a.want : []).map(String)).slice(0, MAX_WANT);
    if (!want.length) bad('Pick a free agent');
    const free = freeAgentsFor(S, me.id);
    if (want.some(c => !free.includes(c))) bad('That castaway is not a free agent');
    const drop = a.drop == null ? null : String(a.drop);
    if (drop && !S.rosters[me.id].includes(drop)) bad('You can only drop someone on your roster');
    if (S.rosters[me.id].length >= S.settings.rosterSize && !drop) bad('Your roster is full: choose who to drop');
    S.claims[me.id] = { want, drop };
  },
  drop(S, me, a, ctx) {
    needOpen(S);
    const c = String(a.cast);
    if (!S.rosters[me.id].includes(c)) bad('That castaway is not on your roster');
    removeFromRoster(S, me.id, c);
    if (S.claims[me.id] && S.claims[me.id].drop === c) S.claims[me.id].drop = null;
    voidStaleTrades(S);
    post(S, ctx.now, 'sys', `${me.name} dropped ${cname(S, c)}`);
  },
  // the replacement an idol earned
  replace(S, me, a, ctx) {
    needOpen(S);
    const k = S.pendingPicks.findIndex(x => x.pid === me.id);
    if (k < 0) bad('You have no replacement pick');
    if (S.rosters[me.id].length >= S.settings.rosterSize) bad('Your roster is full: drop someone first');
    const pool = replacementPool(S, me.id), c = String(a.cast);
    if (!pool.ids.includes(c)) bad(pool.shared ? 'Pick a castaway who is still in the game and not on your roster' : 'Pick one of the free agents');
    S.pendingPicks.splice(k, 1);
    S.rosters[me.id].push(c);
    fixLineup(S, me.id);
    post(S, ctx.now, 'sys', `${me.name} used an idol's replacement pick on ${cname(S, c)}${pool.shared ? ' (shared)' : ''}.`);
  },
  'trade.propose'(S, me, a, ctx) {
    needOpen(S);
    const to = player(S, a.to);
    if (!to || to.id === me.id) bad('Pick another player to trade with');
    const t = { id: 't' + (++S.seq), from: me.id, to: to.id, give: cleanPack(S, a.give), get: cleanPack(S, a.get), status: 'pending', at: ctx.now };
    if (!t.give.cast.length && !t.give.items.length && !t.get.cast.length && !t.get.items.length) bad('Put something in the trade');
    if (S.trades.filter(x => x.status === 'pending' && x.from === me.id).length >= 5) bad('You have 5 open offers: cancel one first');
    const why = tradeProblem(S, t);
    if (why) bad(why);
    S.trades.push(t);
    if (S.trades.length > 80) S.trades = S.trades.filter(x => x.status === 'pending').concat(S.trades.filter(x => x.status !== 'pending').slice(-40)).sort((x, y) => x.at - y.at);
  },
  'trade.accept'(S, me, a, ctx) {
    needOpen(S);
    const t = S.trades.find(x => x.id === a.id && x.status === 'pending' && x.to === me.id);
    if (!t) bad('That offer is no longer open');
    const why = tradeProblem(S, t);
    if (why) { t.status = 'void'; bad(why); }
    executeTrade(S, t, ctx.now);
  },
  'trade.decline'(S, me, a) {
    const t = S.trades.find(x => x.id === a.id && x.status === 'pending' && x.to === me.id);
    if (!t) bad('That offer is no longer open');
    t.status = 'declined';
  },
  'trade.cancel'(S, me, a) {
    const t = S.trades.find(x => x.id === a.id && x.status === 'pending' && x.from === me.id);
    if (!t) bad('That offer is no longer open');
    t.status = 'cancelled';
  },
  chat(S, me, a, ctx) {
    const msg = text(a.text, 280);
    if (!msg) bad('Write a message');
    post(S, ctx.now, 'chat', msg, { pid: me.id });
  },
  react(S, me, a) {
    const f = S.feed.find(x => x.id === a.id);
    if (!f || !REACTS.includes(a.emoji)) bad('That post is gone');
    f.reacts = f.reacts || {};
    const who = f.reacts[a.emoji] || [];
    f.reacts[a.emoji] = who.includes(me.id) ? who.filter(x => x !== me.id) : [...who, me.id];
    if (!f.reacts[a.emoji].length) delete f.reacts[a.emoji];
  },

  // commissioner, during the season
  lock(S, me, a, ctx) { needCommish(me); lock(S, ctx.now); },
  unlock(S, me, a, ctx) {
    needCommish(me);
    if (S.phase !== 'locked' || !S.snaps || S.snaps.ep !== S.week) bad('There is no lock to undo');
    const drafts = S.drafts;
    restore(S, S.snaps.pre, ctx.now, `The commissioner reopened episode ${S.week}.`);
    S.drafts = drafts; S.snaps = null;
  },
  lockAt(S, me, a) {
    needCommish(me); needOpen(S);
    if (a.at === null) { S.lockAt = null; return; }
    const t = Number(a.at);
    if (!isFinite(t) || t < 1e12) bad('Pick a date and time');
    S.lockAt = t;
  },
  'episode.save'(S, me, a) {
    needCommish(me);
    if (S.phase !== 'open' && S.phase !== 'locked') bad('There is no episode to enter results for');
    S.drafts[S.week] = normalizeResults(S, a.results || {}, { strict: true });
  },
  'episode.clear'(S, me) { needCommish(me); delete S.drafts[S.week]; },
  reveal(S, me, a, ctx) { needCommish(me); reveal(S, ctx.now); },
  unreveal(S, me, a, ctx) {
    needCommish(me);
    const ep = S.phase === 'done' ? S.week : S.week - 1;
    if (!(S.phase === 'open' || S.phase === 'done') || !S.snaps || !S.snaps.revealed || S.snaps.ep !== ep) bad('Only the latest reveal can be undone, and only until the next lock');
    const results = S.episodes[ep];
    restore(S, S.snaps.post, ctx.now, `The commissioner took back episode ${ep}'s results.`);
    S.drafts[ep] = results;
    S.snaps.revealed = false;
  },
  merged(S, me, a) { needCommish(me); S.merged = !!a.on; },
};

function needCommish(me) { if (!me.commish) bad('Only the commissioner can do that', 403); }
function needOpen(S) {
  if (S.phase === 'locked') bad('The episode is locked');
  if (S.phase !== 'open') bad('The season is not in play');
}
// Who an idol's replacement pick can take: a free agent, or with none left anyone still in the game (shared).
function replacementPool(S, pid) {
  const free = freeAgentsFor(S, pid);
  if (free.length) return { ids: free, shared: false };
  return { ids: aliveCast(S).filter(c => !S.rosters[pid].includes(c)), shared: true };
}

function act(S, pid, a, ctx) {
  const me = player(S, pid);
  if (!me) bad('Sign in again', 401);
  const fn = Object.prototype.hasOwnProperty.call(ACTIONS, a && a.type) ? ACTIONS[a.type] : null;
  if (!fn) bad('Unknown action');
  fn(S, me, a, ctx);
}

// Things that happen because time passed: the draft clock and a scheduled lock. True when S changed.
function tick(S, ctx) {
  if (S.phase === 'draft' && S.settings.draftSecs > 0 && ctx.now >= S.draft.pickStartedAt + S.settings.draftSecs * 1000) {
    const turn = draftTurn(S), pool = draftable(S, turn.pid);
    draftPick(S, turn.pid, pool[Math.floor(ctx.rng() * pool.length)], ctx.now, true);
    return true;
  }
  if (S.phase === 'open' && S.lockAt && ctx.now >= S.lockAt) { lock(S, ctx.now); return true; }
  return false;
}
function nextTick(S) {
  if (S.phase === 'draft' && S.settings.draftSecs > 0) return S.draft.pickStartedAt + S.settings.draftSecs * 1000;
  if (S.phase === 'open' && S.lockAt) return S.lockAt;
  return null;
}

// ---------- what one player is shown ----------

function view(S, pid, now) {
  const me = player(S, pid);
  if (!me) bad('Sign in again', 401);
  const scores = computeScores(S);
  const open = S.phase === 'open', locked = S.phase === 'locked';
  const K = locked ? S.locked[S.week] : null;
  const season = getSeason(S.seasonId);
  const turn = S.phase === 'draft' ? draftTurn(S) : null;
  const itemView = (i, mine) => ({
    id: i.id, kind: i.kind, owner: i.owner, from: i.from,
    ...(mine ? { on: i.on, playing: i.kind === 'extra' && i.playEp === S.week } : {}),
  });
  const V = {
    v: S.v, now, code: S.code, name: S.name, season: { id: S.seasonId, name: S.seasonName },
    phase: S.phase, week: S.week, merged: S.merged,
    me: { id: me.id, name: me.name, commish: me.commish },
    settings: { ...S.settings, copiesInUse: copies(S), starters: starterCount(S), maxPlayers: MAX_PLAYERS },
    rules: { points: POINTS, balance: BALANCE[S.settings.balance], baseVotes: BASE_VOTES, extraVotes: EXTRA_VOTES, idolsExpireAt: IDOLS_EXPIRE_AT, props: PROPS.map(p => p.text), reacts: REACTS, maxWant: MAX_WANT },
    players: S.players.map(p => ({ id: p.id, name: p.name, commish: p.commish })),
    tribes: S.tribes,
    cast: S.cast.map(c => ({ ...c, tribe: S.tribeOf[c.id] || c.tribe, out: S.out[c.id] ?? null, owners: owners(S, c.id), free: S.phase === 'lobby' ? 0 : freeCopies(S, c.id) })),
    scores,
    feed: S.feed.slice(-120),
  };
  if (S.draft) {
    V.draft = { order: S.draft.order, picks: S.draft.picks, total: S.draft.total, copies: S.draft.copies };
    if (turn) {
      V.draft.turn = turn;
      V.draft.endsAt = S.settings.draftSecs ? S.draft.pickStartedAt + S.settings.draftSecs * 1000 : null;
      V.draft.available = draftable(S, me.id);
    }
  }
  if (S.phase !== 'lobby' && S.phase !== 'draft') {
    // teams: rosters are public; this week's lineup, idol placement and votes only once locked
    V.teams = {};
    for (const p of S.players) {
      const mine = p.id === me.id;
      V.teams[p.id] = {
        roster: S.rosters[p.id],
        lineup: mine ? cleanLineup(S, p.id) : K ? K.lineups[p.id] : null,
        items: S.items.filter(i => i.owner === p.id && !i.spent).map(i => itemView(i, mine)),
        winner: mine ? S.winners[p.id] || null : null,
      };
    }
    const pool = S.pendingPicks.some(x => x.pid === me.id) ? replacementPool(S, me.id) : null;
    V.my = {
      vote: open ? ((S.votes[S.week] || {})[me.id] || { boot: {}, imm: null, props: PROPS.map(() => null) }) : K ? K.votes[me.id] : null,
      cap: open ? voteCap(S, me.id) : K ? K.caps[me.id] : BASE_VOTES,
      claim: S.claims[me.id] || null,
      pendingPicks: S.pendingPicks.filter(x => x.pid === me.id),
      replacementPool: pool,
      freeAgents: freeAgentsFor(S, me.id),
      winnerValueNow: winnerPickValue(S.week),
      winnerValue: S.winners[me.id] ? winnerPickValue(S.winners[me.id].ep) : 0,
      spentItems: S.items.filter(i => i.owner === me.id && i.spent).map(i => ({ id: i.id, kind: i.kind, spent: i.spent, from: i.from })),
    };
    V.thisWeek = {
      ep: S.week, lockAt: S.lockAt, immunityOpen: (open || locked) ? immunityOpen(S) : false,
      opponent: S.phase === 'done' ? null : duelOpponent(S, S.week, me.id),
      pairs: S.phase === 'done' ? [] : duelPairs(S, S.week).map(([a, b]) => [a || 'field', b || 'field']),
      votedIn: open ? S.players.filter(p => { const v = (S.votes[S.week] || {})[p.id]; return v && Object.keys(v.boot).length > 0; }).map(p => p.id) : [],
      waiverLog: S.waiverLog,
      locked: K ? { lineups: K.lineups, votes: K.votes, caps: K.caps, extras: K.extras, idols: K.idols } : null,
    };
    V.trades = S.trades.filter(t => (t.status === 'pending' && (t.from === me.id || t.to === me.id)) || t.status === 'accepted').slice(-30);
    V.episodes = Object.keys(S.episodes).map(Number).sort((a, b) => a - b).map(ep => ({
      ep, results: S.episodes[ep], props: propAnswers(S.episodes[ep]),
      lineups: S.locked[ep].lineups, votes: S.locked[ep].votes, idols: S.locked[ep].idols, extras: S.locked[ep].extras,
    }));
    V.winners = S.phase === 'done' ? S.winners : null;
  }
  if (me.commish) {
    V.commish = {
      seeded: !!(season && season.episodes[S.week]), entered: !!S.drafts[S.week],
      canUnlock: locked && !!S.snaps && S.snaps.ep === S.week,
      canUnreveal: (open || S.phase === 'done') && !!S.snaps && !!S.snaps.revealed && S.snaps.ep === (S.phase === 'done' ? S.week : S.week - 1),
    };
  }
  return V;
}

// The commissioner's editor: what is entered for this week, or the season's own data (spoilers).
function peekEpisode(S, pid) {
  const me = player(S, pid);
  if (!me || !me.commish) bad('Only the commissioner can do that', 403);
  const season = getSeason(S.seasonId);
  return S.drafts[S.week] || (season && season.episodes[S.week] ? normalizeResults(S, season.episodes[S.week]) : null);
}

module.exports = {
  POINTS, BALANCE, PROPS, BASE_VOTES, EXTRA_VOTES, MAX_PLAYERS, GameError,
  newLeague, addPlayer, findPlayerByName, player, act, tick, nextTick, view, peekEpisode,
  computeScores, duelPairs, duelOpponent, copies, freeAgentsFor, replacementPool, normalizeResults,
  draftTurn, draftable, starterCount, winnerPickValue, parseCast, text,
};
