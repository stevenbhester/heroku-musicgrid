// node --test survivor/   Plays whole seasons through the engine: a scripted Survivor 51 replay with
// hand-checked numbers, then a few hundred random leagues where every state is checked for
// broken rules (rosters, lineups, parchments, hidden information, undo).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('./engine');
const { getSeason } = require('./seasons');

const rngFrom = seed => () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const clone = o => JSON.parse(JSON.stringify(o));

function league(n, { seasonId = 's51', customCast, settings, seed = 1 } = {}) {
  const ctx = { now: 1e12, rng: rngFrom(seed) };
  const S = E.newLeague({ code: 'TEST', name: 'Test', seasonId, customCast, now: ctx.now });
  for (let i = 0; i < n; i++) E.addPlayer(S, { name: 'P' + (i + 1), pinHash: 'x', salt: 'y', token: 't' + i, now: ctx.now });
  const do_ = (pid, a) => { ctx.now += 1000; E.act(S, pid, a, ctx); };
  if (settings) do_('p1', { type: 'settings', ...settings });
  return { S, ctx, do: do_, commish: 'p1' };
}
function draftAll(L, choose) {
  L.do(L.commish, { type: 'draft.start' });
  while (L.S.phase === 'draft') {
    const t = E.draftTurn(L.S), pool = E.draftable(L.S, t.pid);
    L.do(t.pid, { type: 'draft.pick', cast: choose ? choose(t, pool) : pool[0] });
  }
}
const throws = (fn, re) => assert.throws(fn, e => e instanceof E.GameError && re.test(e.message), `expected ${re}`);

test('lobby: names, commissioner, settings', () => {
  const L = league(3);
  assert.equal(L.S.players[0].commish, true);
  assert.equal(L.S.players[1].commish, false);
  throws(() => E.addPlayer(L.S, { name: 'p1', now: 1 }), /taken/);
  throws(() => E.addPlayer(L.S, { name: 'x', now: 1 }), /2 letters/);
  throws(() => L.do('p2', { type: 'settings', rosterSize: 3 }), /commissioner/);
  throws(() => L.do('p1', { type: 'settings', rosterSize: 9 }), /2 to 6/);
  L.do('p1', { type: 'settings', rosterSize: 3, balance: 'vote', draftSecs: 0 });
  assert.equal(E.starterCount(L.S), 2);
  L.do('p1', { type: 'kick', pid: 'p3' });
  assert.equal(L.S.players.length, 2);
  throws(() => L.do('p1', { type: 'kick', pid: 'p1' }), /another player/);
});

test('custom cast parsing', () => {
  const { cast, tribes } = E.parseCast('Ann, Red\nBob, Red\nCy, Blue\nDee, Blue\nEd\nFay, Blue\nAnn, Blue');
  assert.equal(cast.length, 7);
  assert.deepEqual(Object.keys(tribes), ['Red', 'Blue', 'Castaways']);
  assert.equal(new Set(cast.map(c => c.id)).size, 7);
  throws(() => E.parseCast('A, x\nB, y'), /at least 6/);
});

test('snake draft order, sharing and the pick clock', () => {
  const L = league(3, { settings: { rosterSize: 2, draftSecs: 30 } });
  L.do('p1', { type: 'draft.start' });
  const order = L.S.draft.order, seen = [];
  throws(() => L.do(order[1], { type: 'draft.pick', cast: 'mike' }), /not your pick/);
  L.do(order[0], { type: 'draft.pick', cast: 'mike' });
  throws(() => L.do(order[1], { type: 'draft.pick', cast: 'mike' }), /not available/);   // 1 copy: 3 teams of 2 from 21
  // clock: nothing before it runs out, an auto pick after
  assert.equal(E.tick(L.S, { now: L.ctx.now + 28000, rng: L.ctx.rng }), false);
  assert.equal(E.tick(L.S, { now: L.ctx.now + 31000, rng: L.ctx.rng }), true);
  assert.equal(L.S.draft.picks[1].auto, true);
  L.ctx.now += 31000;
  while (L.S.phase === 'draft') { const t = E.draftTurn(L.S); seen.push(t.pid); L.do(t.pid, { type: 'draft.pick', cast: E.draftable(L.S, t.pid)[0] }); }
  assert.deepEqual(seen, [order[2], order[2], order[1], order[0]]);
  assert.equal(L.S.phase, 'open'); assert.equal(L.S.week, 1);
  for (const p of L.S.players) { assert.equal(L.S.rosters[p.id].length, 2); assert.equal(L.S.lineups[p.id].starters.length, 1); assert.ok(L.S.lineups[p.id].captain); }
});

test('sharing grows with the league', () => {
  assert.equal(E.copies(league(4).S), 1);     // 16 of 21 drafted, 5 free agents
  assert.equal(E.copies(league(5).S), 2);     // 20 of 21 would leave one: share
  assert.equal(E.copies(league(12).S), 3);
  const L = league(12); draftAll(L);
  for (const c of L.S.cast) assert.ok(L.S.players.filter(p => L.S.rosters[p.id].includes(c.id)).length <= 3);
  const tight = league(6, { settings: { rosterSize: 6, copies: 1 } });
  throws(() => tight.do('p1', { type: 'draft.start' }), /Not enough castaways/);
});

// ---- a scripted Survivor 51 replay, numbers worked out by hand ----
test('Survivor 51 replay: scoring, items, idol replacement, duels', () => {
  const L = league(2, { settings: { rosterSize: 4, draftSecs: 0 } });
  const want = { p1: ['rob', 'mike', 'aaliyah', 'sharonda'], p2: ['jelly', 'devin', 'ana', 'maggie'] };
  draftAll(L, t => want[t.pid].shift());
  const S = L.S;
  // p1 starts rob (captain), mike, aaliyah; sharonda sits
  L.do('p1', { type: 'lineup', starters: ['rob', 'mike', 'aaliyah'], captain: 'rob' });
  L.do('p2', { type: 'lineup', starters: ['jelly', 'devin', 'maggie'], captain: 'jelly' });
  throws(() => L.do('p1', { type: 'lineup', starters: ['rob', 'jelly'] }), /your roster/);
  throws(() => L.do('p1', { type: 'lineup', starters: ['rob', 'mike', 'aaliyah', 'sharonda'] }), /can start 3/);
  throws(() => L.do('p1', { type: 'lineup', starters: ['rob'], captain: 'mike' }), /captain/);
  // parchments
  throws(() => L.do('p1', { type: 'vote', boot: { aaliyah: 11 } }), /10 parchments/);
  throws(() => L.do('p1', { type: 'vote', boot: { aaliyah: 1.5 } }), /whole numbers/);
  throws(() => L.do('p1', { type: 'vote', imm: 'mike' }), /no individual immunity/);
  L.do('p1', { type: 'vote', boot: { aaliyah: 6, jenna: 4 }, props: [false, true] });
  L.do('p2', { type: 'vote', boot: { ana: 10 }, props: [true, true] });
  L.do('p1', { type: 'winner', cast: 'mike' });
  // hidden until the lock
  const v2 = E.view(S, 'p2', L.ctx.now);
  assert.equal(v2.teams.p1.lineup, null);
  assert.equal(v2.teams.p1.winner, null);
  assert.equal(v2.thisWeek.locked, null);
  assert.deepEqual(v2.thisWeek.votedIn.sort(), ['p1', 'p2']);
  assert.ok(!JSON.stringify(v2).includes('"jenna":4'));
  throws(() => L.do('p2', { type: 'lock' }), /commissioner/);
  L.do('p1', { type: 'lock' });
  throws(() => L.do('p1', { type: 'vote', boot: {} }), /locked/);
  throws(() => L.do('p1', { type: 'trade.propose', to: 'p2', give: { cast: ['mike'] }, get: { cast: ['devin'] } }), /locked/);
  assert.deepEqual(E.view(S, 'p2', L.ctx.now).thisWeek.locked.votes.p1.boot, { aaliyah: 6, jenna: 4 });
  L.do('p1', { type: 'reveal' });

  // Episode 1: Aaliyah voted out (Toka), Savu immune, Rob finds an idol, Aaliyah and Jenna miss their Shot in the Dark.
  // p1: rob captain x2: survive 2 + tribe immunity 1 + found 2 = 5 -> 10; mike survive 2; aaliyah snuffed -3 + sitd 1 = -2. roster 10
  //     votes: 6 parchments on aaliyah + prop "played" no (right, +2) + prop "found" yes (right, +2) = 10
  // p2: jelly x2 survive 2 -> 4; devin 2; maggie 2. roster 8. votes: 0 + played yes wrong + found yes right 2 = 2
  let sc = E.computeScores(S);
  assert.deepEqual([sc.eps[1].p1.roster, sc.eps[1].p1.votes], [10, 10]);
  assert.deepEqual([sc.eps[1].p2.roster, sc.eps[1].p2.votes], [8, 2]);
  assert.equal(sc.eps[1].p1.result, 'win'); assert.equal(sc.eps[1].p1.duel, 4);
  assert.equal(sc.eps[1].p2.result, 'loss');
  assert.equal(sc.totals.p1.total, 24); assert.equal(sc.totals.p2.total, 10);
  // Rob was started: p1 holds an idol. Two players: no journey.
  assert.deepEqual(S.items.map(i => [i.kind, i.owner]), [['idol', 'p1']]);
  assert.deepEqual(S.rosters.p1, ['rob', 'mike', 'sharonda']);
  assert.equal(S.out.aaliyah, 1);
  assert.equal(S.week, 2); assert.equal(S.phase, 'open');

  // week 2: p1 fills the hole from the free agents and parks the idol on rob
  const idol = S.items[0].id;
  L.do('p1', { type: 'claim', want: ['carter', 'eric'] });
  throws(() => L.do('p1', { type: 'claim', want: ['jelly'] }), /not a free agent/);
  throws(() => L.do('p2', { type: 'claim', want: ['carter'] }), /roster is full/);
  L.do('p2', { type: 'claim', want: ['carter'], drop: 'ana' });
  L.do('p1', { type: 'idol.place', item: idol, on: 'rob' });
  throws(() => L.do('p2', { type: 'idol.place', item: idol, on: 'jelly' }), /do not hold/);
  throws(() => L.do('p1', { type: 'idol.place', item: idol, on: 'jelly' }), /your roster/);
  assert.equal(E.view(S, 'p2', L.ctx.now).teams.p1.items[0].on, undefined);     // where it sits is secret
  L.do('p1', { type: 'lock' });
  // waivers run worst team first: p2 (10) before p1 (24). p2 gets carter and drops ana; p1 falls to eric.
  assert.deepEqual(S.rosters.p2, ['jelly', 'devin', 'maggie', 'carter']);
  assert.deepEqual(S.rosters.p1, ['rob', 'mike', 'sharonda', 'eric']);
  // undo the lock: everything is as it was, then lock again
  L.do('p1', { type: 'unlock' });
  assert.deepEqual(S.rosters.p1, ['rob', 'mike', 'sharonda']);
  assert.deepEqual(S.claims.p2, { want: ['carter'], drop: 'ana' });
  assert.equal(S.phase, 'open');
  L.do('p1', { type: 'lock' });
  L.do('p1', { type: 'reveal' });
  // Episode 2: Ana out (a free agent again by then), Toka immune, Jelly finds an idol -> p2 gets one.
  assert.deepEqual(S.items.map(i => [i.kind, i.owner]), [['idol', 'p1'], ['idol', 'p2']]);

  // week 3: Rob quits. An idol does not answer a quit: it comes back to p1's hand, and the quit costs -5 (x2 captain).
  L.do('p1', { type: 'lineup', starters: ['rob', 'mike', 'sharonda'], captain: 'rob' });
  L.do('p1', { type: 'lock' }); L.do('p1', { type: 'reveal' });
  sc = E.computeScores(S);
  assert.deepEqual(sc.eps[3].p1.lines.filter(l => l.cast === 'rob'), [{ cast: 'rob', k: 'quit', pts: -10 }]);
  assert.equal(S.items[0].spent, null); assert.equal(S.items[0].on, null);
  assert.equal(S.pendingPicks.length, 0);
  // Devin and Maggie each found an extra vote while started by p2
  assert.equal(S.items.filter(i => i.owner === 'p2' && i.kind === 'extra').length, 2);

  // week 4: p2 plays one extra vote (15 parchments), takes it back (trimmed to 10), plays it again
  const ex = S.items.find(i => i.owner === 'p2' && i.kind === 'extra').id;
  L.do('p2', { type: 'extra.play', item: ex, on: true });
  L.do('p2', { type: 'vote', boot: { jenna: 9, alexis: 6 } });
  L.do('p2', { type: 'extra.play', item: ex, on: false });
  assert.deepEqual(S.votes[4].p2.boot, { jenna: 9, alexis: 1 });
  L.do('p2', { type: 'extra.play', item: ex, on: true });
  L.do('p2', { type: 'vote', boot: { jenna: 15 } });
  // p1 trades the idol and eric for devin
  L.do('p1', { type: 'trade.propose', to: 'p2', give: { cast: ['eric'], items: [idol] }, get: { cast: ['devin'] } });
  throws(() => L.do('p1', { type: 'trade.accept', id: S.trades[0].id }), /no longer open/);
  L.do('p2', { type: 'trade.accept', id: S.trades[0].id });
  assert.deepEqual(S.rosters.p1, ['mike', 'sharonda', 'devin']);
  assert.deepEqual(S.rosters.p2, ['jelly', 'maggie', 'carter', 'eric']);
  assert.equal(S.items[0].owner, 'p2');
  assert.ok(!S.lineups.p2.starters.includes('devin'));
  L.do('p1', { type: 'lock' });
  assert.equal(S.locked[4].caps.p2, 15); assert.equal(S.locked[4].extras.p2, 1);
  L.do('p1', { type: 'reveal' });
  sc = E.computeScores(S);
  assert.equal(sc.eps[4].p2.lines.find(l => l.k === 'parchment').pts, 15);     // Jenna went home
  assert.equal(S.items.find(i => i.id === ex).spent.how, 'played');

  // weeks 5-7: p2 parks an idol on eric and one on carter; nothing happens to them
  const [ia, ib] = S.items.filter(i => i.owner === 'p2' && i.kind === 'idol').map(i => i.id);
  L.do('p2', { type: 'idol.place', item: ia, on: 'carter' });
  throws(() => L.do('p2', { type: 'idol.place', item: ib, on: 'carter' }), /already has an idol/);
  L.do('p2', { type: 'idol.place', item: ib, on: 'maggie' });
  for (let ep = 5; ep <= 6; ep++) { L.do('p1', { type: 'lock' }); L.do('p1', { type: 'reveal' }); }
  // week 7: the merge. The immunity pick opens.
  assert.equal(E.view(S, 'p1', L.ctx.now).thisWeek.immunityOpen, true);
  L.do('p1', { type: 'vote', imm: 'mike', boot: { brady: 3 } });
  L.do('p1', { type: 'lineup', starters: ['mike', 'sharonda', 'devin'], captain: 'mike' });
  L.do('p1', { type: 'lock' }); L.do('p1', { type: 'reveal' });
  sc = E.computeScores(S);
  // mike captain: survive 2 + merge 3 + immunity 5 = 10 -> 20; sharonda 5; devin 5. votes: 3 parchments + pick 4 + props none
  assert.equal(sc.eps[7].p1.roster, 30);
  assert.equal(sc.eps[7].p1.lines.filter(l => l.k === 'immunityPick').length, 1);
  for (let ep = 8; ep <= 9; ep++) { L.do('p1', { type: 'lock' }); L.do('p1', { type: 'reveal' }); }
  // week 10: Maggie and Carter are both voted out with p2's idols on them -> two replacement picks, no -3
  L.do('p2', { type: 'lineup', starters: ['jelly', 'maggie', 'carter'], captain: 'jelly' });
  L.do('p1', { type: 'lock' }); L.do('p1', { type: 'reveal' });
  sc = E.computeScores(S);
  assert.equal(sc.eps[10].p2.lines.filter(l => l.k === 'snuffed').length, 0);
  assert.equal(S.pendingPicks.filter(x => x.pid === 'p2').length, 2);
  assert.deepEqual(S.items.filter(i => i.kind === 'idol').map(i => i.spent.how), ['hit', 'hit']);
  // 7 left: mike sharonda devin (p1), jelly eric (p2), cristian thien-an free. Free agents first.
  let pool = E.replacementPool(S, 'p2');
  assert.deepEqual([pool.shared, pool.ids.sort()], [false, ['cristian', 'thien-an']]);
  throws(() => L.do('p2', { type: 'replace', cast: 'mike' }), /free agents/);
  L.do('p2', { type: 'replace', cast: 'cristian' });
  L.do('p1', { type: 'claim', want: ['thien-an'] });
  L.do('p1', { type: 'lock' });
  // no free agents left: the second pick may share anyone still in the game
  L.do('p1', { type: 'reveal' });   // ep 11: cristian out
  pool = E.replacementPool(S, 'p2');
  assert.equal(pool.shared, true);
  L.do('p2', { type: 'replace', cast: 'mike' });
  assert.ok(S.rosters.p1.includes('mike') && S.rosters.p2.includes('mike'));
  L.do('p1', { type: 'lock' }); L.do('p1', { type: 'reveal' });   // ep 12
  // episode 13 is not in the season's data: the commissioner enters the finale
  assert.equal(S.week, 13);
  L.do('p1', { type: 'lock' });
  throws(() => L.do('p1', { type: 'reveal' }), /Enter this episode/);
  throws(() => L.do('p1', { type: 'episode.save', results: { finale: true, out: [{ id: 'eric' }, { id: 'devin', how: 'fire' }], finalists: ['mike', 'jelly'], winner: 'mike' } }), /Sharonda is neither/);
  throws(() => L.do('p1', { type: 'episode.save', results: { out: [{ id: 'aaliyah' }] } }), /already out/);
  L.do('p1', { type: 'episode.save', results: { finale: true, out: [{ id: 'eric' }, { id: 'devin', how: 'fire' }], finalists: ['mike', 'jelly', 'sharonda'], winner: 'mike', fire: ['jelly'], immunity: ['mike'] } });
  L.do('p1', { type: 'reveal' });
  assert.equal(S.phase, 'done');
  sc = E.computeScores(S);
  assert.equal(sc.totals.p1.winner, 25);     // picked in week 1
  assert.equal(sc.totals.p2.winner, 0);
  for (const p of ['p1', 'p2']) {
    const t = sc.totals[p];
    assert.equal(t.total, t.roster + t.votes + t.duel + t.winner);
    assert.equal(t.wins + t.losses + t.ties, 13);
  }
  // undo the finale and reveal it again: same result
  const before = clone(sc.totals);
  L.do('p1', { type: 'unreveal' });
  assert.equal(S.phase, 'locked'); assert.equal(S.week, 13);
  L.do('p1', { type: 'reveal' });
  assert.deepEqual(E.computeScores(S).totals, before);
});

test('winner pick loses value each week and can be changed', () => {
  assert.deepEqual([1, 2, 5, 10, 11, 13].map(E.winnerPickValue), [25, 23, 17, 7, 5, 5]);
  const L = league(2); draftAll(L);
  L.do('p1', { type: 'winner', cast: 'mike' });
  L.do('p1', { type: 'lock' }); L.do('p1', { type: 'reveal' });
  L.do('p1', { type: 'winner', cast: 'mike' });           // same pick keeps its week
  assert.equal(L.S.winners.p1.ep, 1);
  L.do('p1', { type: 'winner', cast: 'jelly' });
  assert.equal(L.S.winners.p1.ep, 2);
  throws(() => L.do('p1', { type: 'winner', cast: 'aaliyah' }), /still in the game/);
});

test('duels: everyone has one opponent a week, the odd one out faces the field', () => {
  for (const n of [2, 3, 4, 5, 8, 11]) {
    const L = league(n); draftAll(L);
    const met = {};
    for (let ep = 1; ep <= 14; ep++) {
      const seen = [];
      for (const [a, b] of E.duelPairs(L.S, ep)) { for (const x of [a, b]) if (x) seen.push(x); if (a && b) { met[a + b] = 1; met[b + a] = 1; } }
      assert.deepEqual(seen.sort(), L.S.players.map(p => p.id).sort());
      for (const p of L.S.players) { const o = E.duelOpponent(L.S, ep, p.id); assert.ok(o); if (o !== 'field') assert.equal(E.duelOpponent(L.S, ep, o), p.id); }
    }
    if (n <= 8) for (const a of L.S.players) for (const b of L.S.players) if (a !== b) assert.ok(met[a.id + b.id], `${n}: ${a.id} never met ${b.id}`);
  }
});

test('journey: the lowest score of the week comes back with an extra vote', () => {
  const L = league(3, { settings: { draftSecs: 0 } }); draftAll(L);
  L.do('p2', { type: 'vote', boot: { aaliyah: 10 } });
  L.do('p3', { type: 'vote', boot: { aaliyah: 10 } });
  L.do('p1', { type: 'lock' }); L.do('p1', { type: 'reveal' });
  const sc = E.computeScores(L.S).eps[1];
  const low = Math.min(...['p1', 'p2', 'p3'].map(p => sc[p].week));
  const lows = ['p1', 'p2', 'p3'].filter(p => sc[p].week === low);
  assert.deepEqual(L.S.items.filter(i => i.from.journey).map(i => i.owner).sort(), lows.length < 3 ? lows : []);
  assert.ok(L.S.items.some(i => i.from.journey));
});

test('balance: draft-heavy doubles roster points, vote-heavy doubles vote points', () => {
  const run = balance => {
    const L = league(2, { settings: { balance, draftSecs: 0 }, seed: 7 }); draftAll(L);
    L.do('p1', { type: 'vote', boot: { aaliyah: 10 }, props: [false, true] });
    L.do('p1', { type: 'lock' }); L.do('p1', { type: 'reveal' });
    return E.computeScores(L.S).eps[1].p1;
  };
  const b = run('balanced'), d = run('draft'), v = run('vote');
  assert.equal(d.roster, b.roster * 2); assert.equal(d.votes, b.votes);
  assert.equal(v.votes, b.votes * 2); assert.equal(v.roster, b.roster);
  assert.equal(b.votes, 14);
});

test('a scheduled lock fires on its own', () => {
  const L = league(2); draftAll(L);
  L.do('p1', { type: 'lockAt', at: L.ctx.now + 60000 });
  assert.equal(E.nextTick(L.S), L.S.lockAt);
  assert.equal(E.tick(L.S, { now: L.ctx.now + 1000, rng: L.ctx.rng }), false);
  assert.equal(E.tick(L.S, { now: L.ctx.now + 61000, rng: L.ctx.rng }), true);
  assert.equal(L.S.phase, 'locked');
});

test('chat and reactions', () => {
  const L = league(2);
  L.do('p2', { type: 'chat', text: '  hello\u0007 there  ' });
  const f = L.S.feed.at(-1);
  assert.equal(f.text, 'hello there'); assert.equal(f.pid, 'p2');
  L.do('p1', { type: 'react', id: f.id, emoji: '🔥' });
  assert.deepEqual(f.reacts, { '🔥': ['p1'] });
  L.do('p1', { type: 'react', id: f.id, emoji: '🔥' });
  assert.deepEqual(f.reacts, {});
  throws(() => L.do('p1', { type: 'react', id: f.id, emoji: 'x' }), /gone/);
  throws(() => L.do('p1', { type: 'chat', text: '   ' }), /Write a message/);
  throws(() => L.do('p1', { type: 'constructor' }), /Unknown action/);
  throws(() => E.act(L.S, 'nobody', { type: 'chat', text: 'x' }, L.ctx), /Sign in/);
});

// ---- random leagues: every state must obey the rules ----
function check(L, where) {
  const S = L.S, k = E.copies(S), R = S.settings.rosterSize;
  const msg = m => `${where}: ${m}`;
  if (S.phase === 'lobby') return;
  for (const p of S.players) {
    const r = S.rosters[p.id];
    assert.ok(r.length <= R, msg('roster too big'));
    assert.equal(new Set(r).size, r.length, msg('duplicate on a roster'));
    if (S.phase !== 'draft') for (const c of r) assert.equal(S.out[c], undefined, msg(`${c} is out but on a roster`));
    const Lu = S.lineups[p.id];
    assert.ok(Lu.starters.length <= E.starterCount(S), msg('too many starters'));
    for (const c of Lu.starters) assert.ok(r.includes(c), msg('starter not on roster'));
    assert.ok(Lu.captain === null || Lu.starters.includes(Lu.captain), msg('captain not a starter'));
    for (const i of S.items.filter(i => i.owner === p.id && !i.spent && i.on)) assert.ok(r.includes(i.on), msg('idol on a stranger'));
    const V = (S.votes[S.week] || {})[p.id];
    if (V && S.phase === 'open') {
      const cap = E.BASE_VOTES + E.EXTRA_VOTES * S.items.filter(i => i.owner === p.id && !i.spent && i.playEp === S.week).length;
      assert.ok(Object.values(V.boot).reduce((a, b) => a + b, 0) <= cap, msg('over the parchment limit'));
    }
  }
  if (!L.shared) for (const c of S.cast) assert.ok(S.players.filter(p => S.rosters[p.id].includes(c.id)).length <= k, msg(`${c.id} on more than ${k} teams`));
  const sc = E.computeScores(S);
  for (const p of S.players) { const t = sc.totals[p.id]; assert.equal(t.total, t.roster + t.votes + t.duel + t.winner, msg('totals')); }
  for (const ep of Object.keys(sc.eps)) for (const p of S.players) {
    const e = sc.eps[ep][p.id];
    assert.equal(e.lines.reduce((a, l) => a + l.pts, 0), e.week, msg('lines do not add up'));
    if (e.opp && e.opp !== 'field') assert.equal({ win: 'loss', loss: 'win', tie: 'tie' }[e.result], sc.eps[ep][e.opp].result, msg('duel not symmetric'));
  }
  // nobody is shown anyone else's open-week secrets
  if (S.phase === 'open') for (const p of [S.players[(L.viewTurn = (L.viewTurn || 0) + 1) % S.players.length]]) {
    const v = E.view(S, p.id, L.ctx.now);
    for (const q of S.players) if (q.id !== p.id) {
      assert.equal(v.teams[q.id].lineup, null, msg('lineup leaked'));
      assert.ok(v.teams[q.id].items.every(i => i.on === undefined && i.playing === undefined), msg('item use leaked'));
    }
    assert.equal(v.thisWeek.locked, null, msg('votes leaked'));
    assert.ok(!('token' in v.players[0]) && !('pinHash' in v.players[0]), msg('auth leaked'));
    assert.ok(!JSON.stringify(v).includes('pinHash'), msg('auth leaked'));
  }
}

function randomResults(S, rnd, last) {
  const alive = S.cast.filter(c => S.out[c.id] == null).map(c => c.id);
  const pick = () => alive[Math.floor(rnd() * alive.length)];
  const some = (n, f) => Array.from({ length: Math.floor(rnd() * (n + 1)) }, f);
  if (last) {
    const fin = alive.slice(0, Math.min(3, alive.length - 1));
    return { finale: true, finalists: fin, winner: fin[Math.floor(rnd() * fin.length)], out: alive.filter(c => !fin.includes(c)).map((id, i) => ({ id, how: i ? 'voted' : 'fire' })), immunity: [fin[0]] };
  }
  const nOut = Math.min(alive.length - 3, rnd() < 0.2 ? 2 : rnd() < 0.05 ? 0 : 1);
  const out = [];
  while (out.length < nOut) { const id = pick(); if (!out.some(o => o.id === id)) out.push({ id, how: ['voted', 'voted', 'voted', 'twist', 'quit', 'medevac'][Math.floor(rnd() * 6)] }); }
  const merged = alive.length <= 12;
  return {
    out, merge: merged && !S.merged, mergeTribe: 'Merged',
    immunity: merged ? some(1, pick).concat(pick()) : [], reward: some(3, pick),
    tribeImmunity: merged ? [] : [Object.keys(S.tribes)[Math.floor(rnd() * 2)]],
    found: some(2, () => ({ id: pick(), kind: rnd() < 0.5 ? 'idol' : 'adv' })),
    played: some(2, () => ({ id: pick(), kind: rnd() < 0.5 ? 'idol' : 'adv' })),
    sitd: some(1, () => ({ id: pick(), safe: rnd() < 0.2 })),
  };
}

function randomMoves(L, rnd) {
  const S = L.S, any = a => a[Math.floor(rnd() * a.length)];
  const tryDo = (pid, a) => { try { L.do(pid, a); } catch (e) { if (!(e instanceof E.GameError)) throw e; } };
  for (const p of S.players) {
    const alive = S.cast.filter(c => S.out[c.id] == null).map(c => c.id), r = S.rosters[p.id];
    if (rnd() < 0.8) { const st = r.filter(() => rnd() < 0.8); tryDo(p.id, { type: 'lineup', starters: st, captain: rnd() < 0.7 ? any(st) ?? null : null }); }
    for (const i of S.items.filter(i => i.owner === p.id && !i.spent)) {
      if (i.kind === 'idol' && r.length) tryDo(p.id, { type: 'idol.place', item: i.id, on: rnd() < 0.8 ? any(r) : null });
      if (i.kind === 'extra') tryDo(p.id, { type: 'extra.play', item: i.id, on: rnd() < 0.5 });
    }
    if (rnd() < 0.9) { const boot = {}; for (let n = 0; n < 16; n++) { const c = any(alive); boot[c] = (boot[c] || 0) + 1; } tryDo(p.id, { type: 'vote', boot, imm: rnd() < 0.5 ? any(alive) : null, props: [rnd() < 0.5, rnd() < 0.5 ? null : true] }); }
    if (rnd() < 0.3) tryDo(p.id, { type: 'winner', cast: any(alive) });
    if (rnd() < 0.5) tryDo(p.id, { type: 'claim', want: [any(alive), any(alive)], drop: rnd() < 0.6 ? any(r) ?? null : null });
    if (rnd() < 0.1 && r.length) tryDo(p.id, { type: 'drop', cast: any(r) });
    if (S.pendingPicks.some(x => x.pid === p.id)) { const before = S.rosters[p.id].length; tryDo(p.id, { type: 'replace', cast: any(alive) }); if (S.rosters[p.id].length > before && E.replacementPool) L.shared = true; }
    if (rnd() < 0.4 && S.players.length > 1) {
      const q = any(S.players.filter(x => x.id !== p.id));
      const mine = S.items.filter(i => i.owner === p.id && !i.spent).map(i => i.id);
      tryDo(p.id, { type: 'trade.propose', to: q.id, give: { cast: r.filter(() => rnd() < 0.3), items: mine.filter(() => rnd() < 0.3) }, get: { cast: S.rosters[q.id].filter(() => rnd() < 0.3) } });
    }
    for (const t of S.trades.filter(t => t.status === 'pending' && t.to === p.id)) tryDo(p.id, { type: rnd() < 0.6 ? 'trade.accept' : 'trade.decline', id: t.id });
    check(L, `week ${S.week} after ${p.id}`);
  }
}

test('random leagues play to the end without breaking a rule', () => {
  let seasons = 0, items = 0, trades = 0, hits = 0;
  for (let seed = 1; seed <= 160; seed++) {
    const rnd = rngFrom(seed * 7919);
    const n = 2 + Math.floor(rnd() * 11);
    const custom = seed % 3 === 0;
    const customCast = Array.from({ length: 8 + Math.floor(rnd() * 14) }, (_, i) => `C${i}, ${i % 2 ? 'Red' : 'Blue'}`).join('\n');
    const L = league(n, { seed, seasonId: custom ? 'custom' : 's51', customCast, settings: { rosterSize: 2 + Math.floor(rnd() * 4), draftSecs: 0, balance: ['draft', 'balanced', 'vote'][seed % 3] } });
    const S = L.S;
    try { L.do('p1', { type: 'draft.start' }); } catch (e) { if (/Not enough/.test(e.message)) continue; throw e; }
    while (S.phase === 'draft') { const t = E.draftTurn(S), pool = E.draftable(S, t.pid); L.do(t.pid, { type: 'draft.pick', cast: pool[Math.floor(rnd() * pool.length)] }); check(L, 'draft'); }
    let guard = 0;
    while (S.phase !== 'done') {
      assert.ok(++guard < 60, "season never ends");
      randomMoves(L, rnd);
      // lock, undo, lock: the undo restores the open week exactly
      const open = clone(Object.fromEntries(['rosters', 'lineups', 'items', 'claims', 'votes', 'trades', 'pendingPicks'].map(k => [k, S[k]])));
      L.do('p1', { type: 'lock' }); check(L, 'locked');
      if (rnd() < 0.3) {
        L.do('p1', { type: 'unlock' });
        assert.deepEqual(clone(Object.fromEntries(Object.keys(open).map(k => [k, S[k]]))), open, 'unlock did not restore the week');
        L.do('p1', { type: 'lock' });
      }
      const season = getSeason(S.seasonId), aliveN = S.cast.filter(c => S.out[c.id] == null).length;
      if (!(season && season.episodes[S.week])) L.do('p1', { type: 'episode.save', results: randomResults(S, rnd, aliveN <= 5) });
      const locked = clone(Object.fromEntries(['rosters', 'items', 'out', 'week'].map(k => [k, S[k]])));
      L.do('p1', { type: 'reveal' }); check(L, 'revealed');
      if (rnd() < 0.3) {
        const totals = clone(E.computeScores(S).totals), itemsNow = clone(S.items), rostersNow = clone(S.rosters);
        L.do('p1', { type: 'unreveal' });
        assert.deepEqual(clone(Object.fromEntries(Object.keys(locked).map(k => [k, S[k]]))), locked, 'unreveal did not restore the lock');
        L.do('p1', { type: 'reveal' });
        assert.deepEqual(E.computeScores(S).totals, totals, 'second reveal scored differently');
        assert.deepEqual(S.items.map(i => [i.kind, i.owner, i.spent && i.spent.how]), itemsNow.map(i => [i.kind, i.owner, i.spent && i.spent.how]));
        assert.deepEqual(S.rosters, rostersNow);
      }
    }
    seasons++; items += S.items.length; trades += S.trades.filter(t => t.status === 'accepted').length; hits += S.items.filter(i => i.spent && i.spent.how === 'hit').length;
    assert.ok(S.items.filter(i => i.kind === 'idol').every(i => i.spent), 'an idol outlived the season');
    for (const p of S.players) E.view(S, p.id, L.ctx.now);
  }
  // the fuzz has to actually reach the interesting parts
  assert.ok(seasons > 120 && items > 500 && trades > 100 && hits > 20, `thin coverage: ${seasons} seasons, ${items} items, ${trades} trades, ${hits} idol hits`);
});
