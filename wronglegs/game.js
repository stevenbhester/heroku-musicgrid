// Wrong Legs: the whole game (lobbies, rounds, scoring) and its HTTP API, with no dependencies.
// Used two ways, like Robggle: server.js runs it locally with the pages and the Kokoro voice;
// in production the MusicGrid server mounts it at /wl (see musicgrid.js), and the pages live on stevenhester.com.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const C = require('./content.js');
const SPEED = +process.env.WL_SPEED || +process.env.SPEED || 1;           // SPEED=10 for fast testing
const MAX_PLAYERS = 8, MAX_AUDIENCE = 20, TYPES = ['head', 'body', 'legs'];
const CODE_LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';   // no vowels, so codes never spell words
const COLORS = ['#E5383B', '#2B59FF', '#0B8A5B', '#B5179E', '#C75000', '#00798C', '#6A3FD1', '#7A5C00'];
const EMOJI = ['🦷', '🦴', '🧠', '👁️', '🦵', '🦶', '👃', '🫀', '🐙', '🦀', '🐸', '🦆', '🐌', '🍄', '🌶️', '🥨', '🧀', '🍗', '🪓', '🧦', '🎺', '🪩', '🔥', '👑'];
const shuffle = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.random() * (i + 1) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };
const uid = () => crypto.randomBytes(6).toString('hex');
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
const send = (res, ev, d) => { try { res.write(`event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`); } catch {} };
const lobbies = new Map();

// ---------- announcer voice ----------
// The local server plugs in Kokoro (setVoice). Without one, /say answers 503 and the TV makes the voice itself.
let voiceFn = null, baseURL = () => '';
const voiceCache = new Map();   // "who|text" -> Promise<Buffer|null>
function speak(text, who) {
  if (!voiceFn) return Promise.resolve(null);
  const k = who + '|' + text;
  if (voiceCache.has(k)) return voiceCache.get(k);
  const job = voiceFn(text, C.voices[who] || C.voices.announcer).catch(() => null);
  job.then(b => { if (!b) voiceCache.delete(k); });
  voiceCache.set(k, job);
  if (voiceCache.size > 600) voiceCache.delete(voiceCache.keys().next().value);
  return job;
}
// Lines everyone hears a lot are made up front, so they play instantly.
function warm() {
  for (const t of C.shouts) { speak(t, 'red'); speak(t, 'blue'); }
  for (const t of C.houseShouts) speak(t, 'house');
  for (const t of ['Wrong Legs!', 'Vote now!', 'Dead heat! Mash your phones!', 'Round two. Draw spare parts.', 'One more.']) speak(t, 'announcer');
}

function newCode() { for (;;) { let c = ''; for (let i = 0; i < 4; i++) c += CODE_LETTERS[crypto.randomInt(20)]; if (!lobbies.has(c)) return c; } }
function cleanStrokes(a) {
  if (!Array.isArray(a)) return [];
  return a.slice(0, 1500).filter(s => s && /^#[0-9a-f]{6}$/i.test(s.c) && ['p', 'f', 'e'].includes(s.t) && Array.isArray(s.p) && s.p.length >= 2)
    .map(s => ({ c: s.c, t: s.t, w: Math.min(60, Math.max(1, +s.w || 6)), p: s.p.slice(0, 6000).map(n => Math.round(+n) || 0) }));
}

function Lobby() {
  const code = newCode(), screenToken = uid() + uid(), parts = new Map(), tvs = new Set();
  let players = [], hostId = null, G, mode = 'fighters', lastActive = Date.now();
  const house = { id: 'house', name: 'The House', emoji: '🏠', color: '#8a8299', score: 0 };
  const M = () => C.MODES[mode];
  function fresh() {
    G = { phase: 'lobby', round: 0, step: 0, tasks: {}, done: new Set(), texts: { name: [], q: [] }, hands: {},
      fighters: [], queue: [], bout: null, boutNo: 0, champs: [], pool: [], used: {}, hints: {},
      questions: shuffle(M().questions), names: shuffle(M().names), counts: {} };
    for (const t of TYPES) G.hints[t] = shuffle(M().hints[t]);
    house.score = 0;
  }
  fresh();

  // ---------- clock ----------
  let timer = null, endsAt = 0, total = 0, onEnd = null, paused = false, remain = 0, grace = 0, closing = false, side = [];
  function setPhase(phase, secs, end, graceMs = 0) {
    clearTimeout(timer); side.forEach(clearTimeout); side = []; G.phase = phase; G.done = new Set(); G.drafts = {}; G.more = { votes: new Set(), used: 0 }; closing = false;
    total = secs * 1000 / SPEED; endsAt = Date.now() + total; onEnd = end; grace = graceMs; paused = false;
    if (secs) timer = setTimeout(finish, total + grace);
    push();
  }
  const soon = (ms, f) => side.push(setTimeout(() => !paused && f(), ms / SPEED));
  function finish() { clearTimeout(timer); if (G.phase === 'draw' || G.phase === 'guess') useDrafts(); const f = onEnd; onEnd = null; if (f) f(); }
  // When the clock runs out, whatever someone had drawn or typed so far counts (phones send drafts as they go).
  function useDrafts() {
    for (const [id, d] of Object.entries(G.drafts || {})) {
      const p = players.find(p => p.id === id), t = G.tasks[id]; if (!p || !t || G.done.has(id)) continue;
      if (G.phase === 'draw' && d.strokes?.length) acts.draw(p, { task: t.id, strokes: d.strokes });
      if (G.phase === 'guess' && d.text) acts.guess(p, { task: t.id, text: d.text });
    }
  }
  // Extra time: if most of the room taps "more time", the drawing clock gets 30 more seconds (twice at most).
  const MORE_SECS = 30, MORE_MAX = 2;
  function moreNeeded() { return Math.floor(players.filter(p => !p.aud && online(p)).length / 2) + 1; }
  function addTime() {
    if (closing || paused || !onEnd) return;
    const add = MORE_SECS * 1000 / SPEED; endsAt += add; total += add; G.more.used++; G.more.votes = new Set();
    clearTimeout(timer); timer = setTimeout(finish, endsAt - Date.now() + grace); toTV('moretime', { secs: MORE_SECS }); push();
  }
  function finishSoon(ms) { if (closing || paused) return; closing = true; clearTimeout(timer); timer = setTimeout(finish, ms / SPEED); }
  function togglePause() {
    if (!onEnd || closing) return;
    if (!paused) { paused = true; remain = Math.max(500, endsAt - Date.now()); clearTimeout(timer); }
    else { paused = false; endsAt = Date.now() + remain; timer = setTimeout(finish, remain + grace); checkDone(); }
    push();
  }
  const online = p => p.streams.size > 0;
  const active = () => players.filter(p => !p.aud && (online(p) || Date.now() - p.seen < 60000));

  // ---------- game flow ----------
  function startGame() {
    if (G.phase !== 'lobby' || players.filter(p => !p.aud && online(p)).length < 3) return;
    players = players.filter(online); players.forEach(p => p.score = 0); fresh();
    if (mode === 'telephone') return telephone();
    startRound(1);
  }
  function startRound(r) { G.round = r; G.step = 0; G.texts.name = []; G.counts = {}; drawStep(); }
  function drawStep() {
    G.tasks = {};
    active().forEach((p, i) => {
      const type = G.round === 1 ? TYPES[G.step] : TYPES[(i + G.step) % 3];
      if (!G.hints[type].length) G.hints[type] = shuffle(M().hints[type]);
      G.tasks[p.id] = { id: uid(), type, hint: G.hints[type].pop() };
    });
    setPhase('draw', 75, () => ++G.step < (G.round === 1 ? 3 : 2) ? drawStep() : setPhase('write', G.round === 1 ? 60 : 45, buildPhase, 1200), 1800);
  }
  const starter = (t, i) => `starter-${mode}-${t}-${i}`;
  function buildPhase() {
    const ps = active(); G.hands = {}; ps.forEach(p => G.hands[p.id] = { head: [], body: [], legs: [], name: [] });
    for (const t of TYPES) {
      const pool = G.pool.filter(x => x.type === t).map(x => ({ id: x.id, by: x.by }));
      for (let i = 0; pool.length < 4; i++) pool.push({ id: starter(t, i), by: null });
      const dealt = {};
      for (const p of shuffle(ps)) {
        // Prefer other people's drawings, then ones nobody has used yet, then the least dealt.
        const w = x => (x.by === p.id ? 50 : 0) + (x.by ? 0 : 60) + (G.used[x.id] || 0) * 5 + (dealt[x.id] || 0) + Math.random() * .9;
        const pick = pool.map(x => [w(x), x]).sort((a, b) => a[0] - b[0]).slice(0, 3).map(x => x[1]);
        pick.forEach(x => dealt[x.id] = (dealt[x.id] || 0) + 1);
        G.hands[p.id][t] = shuffle(pick.map(x => x.id));
      }
    }
    const pool = shuffle(G.texts.name);
    for (let n = 0; n < 3; n++) for (const p of ps) {
      const i = pool.findIndex(x => x.by !== p.id);
      G.hands[p.id].name.push(i >= 0 ? pool.splice(i, 1)[0] : { text: bankName(), by: null });
    }
    G.roundFighters = [];
    setPhase('build', 60, () => {
      for (const id of Object.keys(G.hands)) if (!G.roundFighters.some(f => f.owner === id) && players.some(p => p.id === id)) addFighter(id, {});
      houseFighter();
      G.queue = shuffle(G.roundFighters);
      nextBout();
    }, 1500);
  }
  function bankName() { if (!G.names.length) G.names = shuffle(M().names); return G.names.pop(); }
  function addFighter(owner, c) {
    const h = G.hands[owner], at = k => h[k][[0, 1, 2].includes(c[k]) ? c[k] : Math.random() * 3 | 0];
    const f = { id: uid(), owner, ownerName: nameOf(owner), round: G.round, wins: 0, name: at('name') };
    for (const t of TYPES) { f[t] = at(t); G.used[f[t]] = (G.used[f[t]] || 0) + 1; }
    G.fighters.push(f); G.roundFighters.push(f);
  }
  // The House enters one of its own each round: its stock parts, plus any drawing nobody used.
  function houseFighter() {
    const f = { id: uid(), owner: 'house', ownerName: house.name, round: G.round, wins: 0, name: { text: bankName(), by: null } };
    for (const t of TYPES) {
      const spare = G.pool.filter(x => x.type === t && !G.used[x.id]);
      f[t] = spare.length && Math.random() < .5 ? spare[Math.random() * spare.length | 0].id : starter(t, Math.random() * 3 | 0);
      G.used[f[t]] = (G.used[f[t]] || 0) + 1;
    }
    G.fighters.push(f); G.roundFighters.push(f);
  }
  function pickQuestion() {
    const own = G.texts.q;
    // Players' own contests always come first; stock ones only once theirs run out.
    if (own.length) return own.splice(Math.random() * own.length | 0, 1)[0];
    if (!G.questions.length) G.questions = shuffle(M().questions);
    return { text: G.questions.pop(), by: null };
  }
  // ---------- Telephone: each chain starts as a secret prompt; draw head, guess, draw body, guess, draw legs, name it ----------
  const STEPS = [['draw', 'head'], ['guess'], ['draw', 'body'], ['guess'], ['draw', 'legs'], ['guess']];
  function telephone() {
    const ps = shuffle(active()), prompts = shuffle(M().prompts);
    G.round = 1; G.order = ps.map(p => p.id);
    G.chains = ps.map((p, i) => ({ owner: p.id, prompt: prompts[i % prompts.length], steps: [] }));
    chainStep(0);
  }
  const lastText = ch => { for (let i = ch.steps.length - 1; i >= 0; i--) if (ch.steps[i].kind === 'guess') return ch.steps[i].text; return ch.prompt; };
  const chainParts = ch => ch.steps.filter(x => x.kind === 'draw').map(x => ({ type: x.type, id: x.part }));
  function chainStep(k) {
    G.step = k; G.tasks = {}; const [kind, type] = STEPS[k], n = G.chains.length;
    // Pass along: player i works on chain i+k, so nobody sees the step before theirs coming from themself (with 3+ players).
    G.order.forEach((id, i) => {
      const ci = (i + (n === 3 ? [0, 1, 2, 1, 0, 2][k] : k)) % n, ch = G.chains[ci];   // 3 players: nobody guesses their own prompt
      G.tasks[id] = kind === 'draw' ? { id: uid(), kind, type, chain: ci, cue: lastText(ch), first: k === 0 } : { id: uid(), kind, chain: ci, parts: chainParts(ch), last: k === 5 };
    });
    const done = () => {
      // Anyone who ran out of time: a stock part, or the last guess carried forward.
      for (const [id, t] of Object.entries(G.tasks)) {
        const ch = G.chains[t.chain]; if (ch.steps[k]) continue;
        ch.steps[k] = t.kind === 'draw' ? { kind: 'draw', type: t.type, part: `starter-fighters-${t.type}-${Math.random() * 4 | 0}`, by: null } : { kind: 'guess', text: lastText(ch), by: null, carried: true };
      }
      if (k < 5) return chainStep(k + 1);
      G.reveals = 0; reveal();
    };
    setPhase(kind === 'draw' ? 'draw' : 'guess', kind === 'draw' ? 60 : 30, done, 1800);
  }
  function reveal() {
    if (G.reveals >= G.chains.length) {
      // Every chain becomes a creature, named by its last guess, and they face off.
      G.roundFighters = [];
      G.chains.forEach(ch => {
        const d = ch.steps.filter(x => x.kind === 'draw'), last = ch.steps[5];
        // Everyone had a hand in it, so nobody owns it: all players vote in every fight.
        const f = { id: uid(), owner: null, ownerName: `Started as “${ch.prompt}”`, crew: [ch.owner, ...ch.steps.map(x => x.by).filter(Boolean)], round: 1, wins: 0, name: { text: last.text, by: last.by } };
        d.forEach(x => f[x.type] = x.part); G.fighters.push(f); G.roundFighters.push(f);
      });
      G.queue = shuffle(G.roundFighters); return nextBout();
    }
    // The person whose secret prompt it was tells the story: they tap Next on their phone, like flipping pages.
    // If they don't (or they're offline), it moves on by itself.
    G.reveal = { chain: G.reveals++, favs: {}, shown: 0, tok: 0, last: 0 };
    setPhase('reveal', 120, () => {
      const ch = G.chains[G.reveal.chain];
      for (const i of Object.values(G.reveal.favs)) { const by = ch.steps[i]?.by, p = players.find(p => p.id === by); if (p) p.score += 100; }
      reveal();
    });
    autoReveal(true);
  }
  function revealNext(byOwner) {
    const R = G.reveal; if (G.phase !== 'reveal' || R.shown >= 6 || paused) return;
    if (byOwner && Date.now() - R.last < 1400 / SPEED) return;      // let the announcer keep up
    R.shown++; R.last = Date.now(); push();
    if (R.shown < 6) return autoReveal();
    soon(12000, () => finishSoon(0));                                // time to laugh and pick a favorite
  }
  function autoReveal(first) {
    const R = G.reveal, tok = ++R.tok, o = players.find(p => p.id === G.chains[R.chain].owner);
    soon(first ? 4000 : o && online(o) ? 8000 : 4000, () => tok === R.tok && revealNext(false));
  }
  function nextBout() {
    if (G.queue.length < 2) {
      G.champs.push(G.queue[0]); G.bout = null;
      return setPhase('champ', 9, () => mode === 'telephone' ? endGame() : G.round === 1 ? startRound(2) : G.champs[0] === G.champs[1] ? endGame() : bout(G.champs[0], G.champs[1], true));
    }
    bout(G.queue.shift(), G.queue.shift(), false);
  }
  function bout(a, b, title) {
    G.boutNo++;
    G.bout = { id: uid(), f: [a, b], q: pickQuestion(), title, left: title ? 0 : G.queue.length, votes: {}, mash: [0, 0], mashBy: {}, shouts: {}, winner: null };
    setPhase('intro', title ? 11 : 8, votePhase);
  }
  const owners = () => G.bout.f.map(f => f.owner);
  const voters = () => players.filter(p => !owners().includes(p.id));
  function votePhase() {
    G.bout.minVote = Date.now() + 8000 / SPEED;          // makers always get a few seconds to shout
    setPhase('vote', 25, tally);
    const hs = G.bout.f.findIndex(f => f.owner === 'house');
    if (hs >= 0) soon(3000 + Math.random() * 6000, () => shout(hs, C.houseShouts[Math.random() * C.houseShouts.length | 0]));
  }
  function shout(s, text) { const house = G.bout.f[s].owner === 'house'; speak(text, house ? 'house' : s ? 'blue' : 'red'); toTV('shout', { side: s, text, house }); }
  const tallyOf = B => [0, 1].map(s => Object.values(B.votes).filter(v => v === s).length);
  function tally() {
    const B = G.bout, [a, b] = tallyOf(B);
    if (a !== b) return result(a > b ? 0 : 1);
    setPhase('mash', 10, () => { const [x, y] = B.mash; B.mashed = true; result(x === y ? Math.random() * 2 | 0 : x > y ? 0 : 1); }, 500);
    const hs = B.f.findIndex(f => f.owner === 'house');      // The House mashes too, at a steady 6 taps a second
    if (hs >= 0) for (let t = 3600; t < 10000; t += 500) soon(t, () => { if (mashOpen()) { B.mash[hs] += 3; toTV('mash', B.mash); } });
  }
  const mashOpen = () => G.phase === 'mash' && !paused && endsAt - Date.now() < 6500 / SPEED;   // 3.5s get-ready, then go
  const mashSide = id => { const B = G.bout, o = [0, 1].filter(s => B.f[s].owner === id); return o.length === 1 ? o[0] : o.length ? null : B.votes[id] ?? null; };
  function result(w) {
    const B = G.bout, t = tallyOf(B), x = B.title ? 2 : 1, f = B.f[w]; B.winner = w; f.wins++;
    B.flawless = t[w] > 1 && t[1 - w] === 0; B.gains = {};
    // Anything nobody here made (stock parts, names, questions) earns points for The House.
    const pay = (id, n) => {
      if (!id && mode === 'telephone') return;
      id = id || 'house'; const p = id === 'house' ? house : players.find(p => p.id === id);
      if (p && n) { p.score += n * x; B.gains[id] = (B.gains[id] || 0) + n * x; }
    };
    if (f.owner) { pay(f.owner, 500 + (B.flawless ? 250 : 0)); [0, 1].forEach(s => pay(B.f[s].owner, t[s] * 100)); }
    // Stock pieces earn The House half what a person's would; stock questions earn nothing.
    for (const k of TYPES) { const by = parts.get(f[k])?.by; pay(by, by ? 150 : 75); }
    pay(f.name.by, f.name.by ? 100 : 50); if (B.q.by) pay(B.q.by, 100);
    setPhase('result', 8.5, () => { if (B.title) return endGame(); G.queue.push(f); nextBout(); });
  }
  function endGame() { onEnd = null; setPhase('end', 0, null); }
  function checkDone() {
    if (!players.some(online)) return;    // everyone's Wi-Fi blipped: leave the clock alone
    const need = ids => ids.length && ids.every(id => { const p = players.find(p => p.id === id); return G.done.has(id) || !p || !online(p); });
    if ((G.phase === 'draw' || G.phase === 'guess') && need(Object.keys(G.tasks))) finishSoon(900);
    if (G.phase === 'reveal' && G.reveal.shown >= 6 && need(players.map(p => p.id))) finishSoon(4000);
    if (G.phase === 'build' && need(Object.keys(G.hands))) finishSoon(900);
    if (G.phase === 'vote' && need(voters().map(p => p.id))) finishSoon(Math.max(2500, (G.bout.minVote - Date.now()) * SPEED));
  }

  // ---------- what each screen sees ----------
  const nameOf = id => id === 'house' ? house.name : players.find(p => p.id === id)?.name || null;
  const credit = id => id ? nameOf(id) : mode === 'telephone' ? 'Time ran out' : house.name;   // no House in Telephone
  function viewFighter(f, credits) {
    const v = { id: f.id, owner: credits ? f.owner : null, ownerName: credits ? f.ownerName : null, name: f.name.text, head: f.head, body: f.body, legs: f.legs, wins: f.wins, round: f.round };
    if (credits) v.credits = { head: credit(parts.get(f.head)?.by), body: credit(parts.get(f.body)?.by), legs: credit(parts.get(f.legs)?.by), name: credit(f.name.by) };
    return v;
  }
  function view(me) {
    const s = { v: ver, code, mode, phase: G.phase, round: G.round, step: G.step, boutNo: G.boutNo, paused, total, hostId, house: { ...house },
      left: paused ? remain : Math.max(0, endsAt - Date.now()), speed: SPEED,
      more: G.phase === 'draw' ? { n: G.more.votes.size, need: moreNeeded(), used: G.more.used, max: MORE_MAX, secs: MORE_SECS } : null,
      players: players.map(p => ({ id: p.id, name: p.name, emoji: p.emoji, color: p.color, score: p.score, aud: p.aud, online: online(p), done: G.done.has(p.id), count: G.counts[p.id] || 0 })) };
    if (!me) s.join = `${baseURL()}/?c=${code}`, s.base = baseURL(), s.voices = C.voices;
    const B = G.bout;
    if (B && ['intro', 'vote', 'mash', 'result'].includes(G.phase)) {
      const show = G.phase === 'result';
      s.bout = { id: B.id, title: B.title, left: B.left, q: B.q.text, qBy: show ? credit(B.q.by) : null, f: B.f.map(f => viewFighter(f, show)),
        nvotes: Object.keys(B.votes).length, nvoters: voters().filter(online).length, house: B.f.findIndex(f => f.owner === 'house') };
      if (G.phase === 'mash' || show) s.bout.mash = B.mash;
      if (show) Object.assign(s.bout, { winner: B.winner, tally: tallyOf(B), flawless: B.flawless, mashed: !!B.mashed, gains: B.gains, votes: B.votes });
    }
    if (G.phase === 'reveal') {
      const ch = G.chains[G.reveal.chain];
      s.reveal = { shown: G.reveal.shown, n: G.reveal.chain + 1, of: G.chains.length, prompt: ch.prompt, owner: nameOf(ch.owner), ownerId: ch.owner, steps: ch.steps.slice(0, G.reveal.shown).map(x => ({ ...x, byName: x.by ? nameOf(x.by) : null })), nfavs: Object.keys(G.reveal.favs).length };
      if (me) s.reveal.myFav = G.reveal.favs[me.id] ?? null;
    }
    if (!me && (G.phase === 'draw' || G.phase === 'guess') && mode === 'telephone') s.chain = { step: G.step };
    if (G.phase === 'champ') s.champ = viewFighter(G.champs[G.champs.length - 1], true);
    if (G.phase === 'end') s.gallery = G.fighters.map(f => viewFighter(f, true));
    if (me) {
      s.me = { id: me.id, name: me.name, emoji: me.emoji, color: me.color, aud: me.aud, score: me.score, done: G.done.has(me.id), host: me.id === hostId };
      if (G.phase === 'draw' || G.phase === 'guess') s.task = G.tasks[me.id] || null;
      if (s.more) s.more.mine = G.more.votes.has(me.id);
      if (G.phase === 'build' && G.hands[me.id]) { const h = G.hands[me.id]; s.hand = { ...h, name: h.name.map(x => x.text) }; }
      if (s.bout) { s.bout.mine = [0, 1].filter(i => B.f[i].owner === me.id); s.bout.myVote = B.votes[me.id] ?? null; s.bout.mashSide = mashSide(me.id); }
      if (G.phase === 'end') s.gallery.forEach(f => f.mine = f.owner === me.id || !!G.fighters.find(x => x.id === f.id)?.crew?.includes(me.id));
    }
    return s;
  }
  // Every update gets a number; check-ins carry the latest one, so a screen that missed an update knows to catch up.
  let ver = 0;
  function push() {
    ver++;
    if (tvs.size) { const v = view(null); tvs.forEach(r => send(r, 'state', v)); }
    for (const p of players) if (p.streams.size) { const v = view(p); p.streams.forEach(r => send(r, 'state', v)); }
  }
  const toTV = (ev, d) => tvs.forEach(r => send(r, ev, d));

  // Like Robggle: the host is the first player; if they're gone 30 seconds, the next one online takes over.
  function pickHost() {
    const h = players.find(p => p.id === hostId);
    if (h && (online(h) || Date.now() - h.seen < 30000)) return;
    const n = players.find(p => !p.aud && online(p)) || players.find(p => !p.aud);
    if ((n && n.id) !== hostId) { hostId = n ? n.id : null; push(); }
  }
  const freeColor = () => COLORS.find(c => !players.some(p => !p.aud && p.color === c)) || '#555555';
  function promote() { for (const p of players) if (p.aud && players.filter(q => !q.aud).length < MAX_PLAYERS) { p.aud = false; p.color = freeColor(); } }

  const acts = {
    draw(p, b) {
      const t = G.tasks[p.id]; if (G.phase !== 'draw' || !t || t.id !== b.task || G.done.has(p.id)) return;
      const strokes = cleanStrokes(b.strokes); G.done.add(p.id);
      if (strokes.length) { const x = { id: t.id, type: t.type, by: p.id, strokes }; parts.set(x.id, x); G.pool.push(x); }
      if (t.chain != null && strokes.length) G.chains[t.chain].steps[G.step] = { kind: 'draw', type: t.type, part: t.id, by: p.id };
    },
    draft(p, b) {
      const t = G.tasks[p.id]; if (!['draw', 'guess'].includes(G.phase) || !t || t.id !== b.task || G.done.has(p.id)) return false;
      G.drafts[p.id] = b.strokes ? { strokes: cleanStrokes(b.strokes) } : { text: clean(b.text, 40) }; return false;
    },
    more(p) {
      if (G.phase !== 'draw' || p.aud || G.more.used >= MORE_MAX || closing) return false;
      G.more.votes.has(p.id) ? G.more.votes.delete(p.id) : G.more.votes.add(p.id);
      if (G.more.votes.size >= moreNeeded()) addTime(); else push();
      return false;
    },
    guess(p, b) {
      const t = G.tasks[p.id]; if (G.phase !== 'guess' || !t || t.id !== b.task || G.done.has(p.id)) return;
      const text = clean(b.text, 40); if (!text) return;
      G.done.add(p.id); G.chains[t.chain].steps[G.step] = { kind: 'guess', text, by: p.id };
    },
    next(p) { if (G.phase === 'reveal' && G.chains[G.reveal.chain].owner === p.id) revealNext(true); return false; },
    fav(p, b) {
      if (G.phase !== 'reveal' || b.i >= G.reveal.shown) return; const st = G.chains[G.reveal.chain].steps[b.i];
      if (!st || !st.by || st.by === p.id) return; G.reveal.favs[p.id] = b.i; G.done.add(p.id);
    },
    write(p, b) {
      if (G.phase !== 'write' || p.aud || !['name', 'q'].includes(b.kind) || (G.counts[p.id] || 0) >= 30) return;
      const text = clean(b.text, b.kind === 'q' ? 60 : 30).replace(/^(who wins at|who'?s more likely to|which would you rather take|where would you rather)\s*/i, '').replace(/[?.…]+$/, '');
      if (!text) return;
      G.texts[b.kind].push({ text, by: p.id }); G.counts[p.id] = (G.counts[p.id] || 0) + 1;
    },
    build(p, b) { if (G.phase !== 'build' || !G.hands[p.id] || G.done.has(p.id)) return; G.done.add(p.id); addFighter(p.id, b); },
    vote(p, b) { if (G.phase !== 'vote' || ![0, 1].includes(b.side) || !voters().includes(p)) return; G.bout.votes[p.id] = b.side; G.done.add(p.id); },
    shout(p, b) {
      const B = G.bout; if (!['intro', 'vote'].includes(G.phase) || ![0, 1].includes(b.side)) return false;
      if (B.f[b.side].owner !== p.id && !(B.f[b.side].owner === null && B.votes[p.id] === b.side)) return false;
      const n = B.shouts[p.id] ||= { n: 0, t: 0 }; if (n.n >= 4 || Date.now() - n.t < 2500) return false;
      const text = clean(b.text, 40); if (!text) return false; n.n++; n.t = Date.now(); shout(b.side, text); return false;
    },
    mash(p, b) {
      const s = mashOpen() ? mashSide(p.id) : null; if (s === null) return false;
      const r = G.bout.mashBy[p.id] ||= { n: 0, t0: Date.now() - 500 }, cap = (Date.now() - r.t0) / 1000 * 14 * SPEED;   // max 14 taps a second
      const n = Math.max(0, Math.min(b.n | 0, Math.floor(cap - r.n))); r.n += n; G.bout.mash[s] += n;
      toTV('mash', G.bout.mash); return false;
    },
    throw(p, b) {
      if (!['intro', 'vote', 'result'].includes(G.phase) || ![0, 1].includes(b.side) || !C.throwables.includes(b.e)) return false;
      if (Date.now() - (p.threw || 0) < 110) return false; p.threw = Date.now();
      toTV('throw', { side: b.side, e: b.e, color: p.color }); return false;
    },
    emoji(p, b) { if (EMOJI.includes(b.e)) p.emoji = b.e; },
    leave(p) { if (G.phase === 'lobby') { players = players.filter(q => q !== p); p.streams.forEach(r => r.end()); promote(); pickHost(); } }
  };
  // The host's phone and the TV share these.
  const hostActs = {
    start: startGame, pause: togglePause,
    mode(b) { if (G.phase === 'lobby' && Object.hasOwn(C.MODES, b.mode)) { mode = b.mode; fresh(); } },
    skip() { if (onEnd && !['lobby', 'end'].includes(G.phase)) finish(); },
    again() { if (G.phase !== 'end') return; fresh(); players.forEach(p => p.score = 0); parts.clear(); promote(); setPhase('lobby', 0, null); },
    kick(b) {
      const p = players.find(p => p.id === b.id); if (!p || p.id === hostId) return;
      p.streams.forEach(r => { send(r, 'kicked', { by: 'the host' }); r.end(); });
      players = players.filter(q => q !== p); promote(); checkDone();
    }
  };
  function join(b) {
    const name = clean(b.name, 12); if (!name) return { error: 'Type a name first.' };
    const same = players.find(p => p.name.toLowerCase() === name.toLowerCase());
    if (same) { if (online(same)) return { error: 'Someone here already has that name.' }; return { token: same.token }; }  // a dropped phone coming back
    if (G.phase === 'lobby') players = players.filter(p => online(p) || Date.now() - p.seen < 60000);
    const aud = players.filter(p => !p.aud).length >= MAX_PLAYERS;
    if (aud && players.filter(p => p.aud).length >= MAX_AUDIENCE) return { error: 'This game is full.' };
    const p = { id: uid(), token: uid() + uid(), name, score: 0, aud, streams: new Set(), seen: Date.now(),
      emoji: EMOJI.includes(b.emoji) ? b.emoji : EMOJI[crypto.randomInt(EMOJI.length)], color: aud ? '#555555' : freeColor() };
    players.push(p); if (!hostId && !aud) hostId = p.id; push(); return { token: p.token };
  }

  return {
    code, screenToken, parts, join,
    get idle() { return Date.now() - lastActive; },
    tick() { if (tvs.size || players.some(online)) lastActive = Date.now(); pickHost(); },
    stream(res, q) {
      if (q.get('tv') === screenToken) { tvs.add(res); send(res, 'state', view(null)); return () => tvs.delete(res); }
      const p = players.find(p => p.token === q.get('t'));
      if (!p) { send(res, 'kicked', { by: null }); res.end(); return () => {}; }
      p.streams.add(res); p.seen = Date.now(); pickHost(); push();
      return () => { p.streams.delete(res); p.seen = Date.now(); setTimeout(() => { if (!online(p)) { checkDone(); pickHost(); push(); } }, 4000); };
    },
    act(b) {
      const isTV = b.tv && b.tv === screenToken, p = !isTV && players.find(p => p.token === b.token);
      if (!isTV && !p) return { error: 'gone' };
      if (Object.hasOwn(hostActs, b.act) && (isTV || p.id === hostId)) { hostActs[b.act](b); push(); return { ok: 1 }; }
      if (p && Object.hasOwn(acts, b.act) && acts[b.act](p, b) !== false) { checkDone(); push(); }
      return { ok: 1 };
    },
    beat() { const d = { v: ver }; tvs.forEach(r => send(r, 'ping', d)); players.forEach(p => p.streams.forEach(r => send(r, 'ping', d))); },
    close() { clearTimeout(timer); tvs.forEach(r => r.end()); players.forEach(p => p.streams.forEach(r => r.end())); }
  };
}
setInterval(() => {
  for (const [c, l] of lobbies) { l.tick(); l.beat(); if (l.idle > 45 * 60000) { l.close(); lobbies.delete(c); } }
}, 5000);


// ---------- http ----------
// Allowed pages: stevenhester.com, and local copies.
const ORIGINS = /^(https:\/\/(www\.)?stevenhester\.com|http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(:\d+)?)$/;
function handle(req, res) {
  const o = req.headers.origin;
  if (o && ORIGINS.test(o)) { res.setHeader('access-control-allow-origin', o); res.setHeader('vary', 'origin'); }
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400' }); return res.end(), true; }
  const u = new URL(req.url, 'http://x'), lob = () => lobbies.get(String(u.searchParams.get('c') || '').toUpperCase());
  const json = (o, code = 200) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
  if (req.method === 'GET') {
    if (u.pathname === '/health') return json({ ok: 1, games: lobbies.size, voice: !!voiceFn }), true;
    if (u.pathname === '/part') { const p = lob()?.parts.get(u.searchParams.get('id')); p ? json(p.strokes) : json([], 404); return true; }
    if (u.pathname === '/open') return json({ open: !!lob() }), true;
    if (u.pathname === '/say') {
      const l = lob(), t = clean(u.searchParams.get('t'), 300), who = u.searchParams.get('v');
      if (!l || u.searchParams.get('tv') !== l.screenToken || !t) return json({}, 403), true;
      speak(t, who).then(b => { if (!b) return json({ error: 'no voice' }, 503); res.writeHead(200, { 'content-type': 'audio/wav', 'cache-control': 'max-age=3600' }); res.end(b); }); return true;
    }
    if (u.pathname === '/events') {
      const l = lob();
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' }); res.write('retry: 800\n\n');
      if (!l) { send(res, 'gone', {}); res.end(); return true; }
      const bye = l.stream(res, u.searchParams); req.on('close', bye); return true;
    }
    return false;
  }
  if (req.method !== 'POST' || !['/create', '/join', '/act'].includes(u.pathname)) return false;
  if (!/^application\/json/.test(req.headers['content-type'] || '')) return json({}, 415), true;
  let body = '', dead = false; req.setEncoding('utf8');
  req.on('data', d => { body += d; if (body.length > 2e6 && !dead) { dead = true; json({ error: 'too big' }, 413); req.destroy(); } });
  req.on('end', () => {
    if (dead) return;
    try {
      const b = JSON.parse(body || '{}');
      if (u.pathname === '/create') {
        if (lobbies.size > 200) return json({ error: 'Too many games running.' }, 503);
        const l = Lobby(); lobbies.set(l.code, l); return json({ code: l.code, tv: l.screenToken });
      }
      const l = lobbies.get(String(b.code || '').toUpperCase());
      if (!l) return json({ error: "That game doesn't exist (or it ended).", code: 'nolobby' });
      if (u.pathname === '/join') return json({ ...l.join(b), code: l.code });
      if (u.pathname === '/act') { const r = l.act(b); return json(r, r.error ? 410 : 200); }
      json({}, 404);
    } catch (e) { console.error(e); if (!res.headersSent) json({ error: 'bad request' }, 400); }
  });
  return true;
}

module.exports = { handle, setVoice(fn) { voiceFn = fn; warm(); }, setBase(fn) { baseURL = fn; } };
