// Checks Last Mile's friends routes on in-memory stores: node lastmile/friends.test.js
// (no database, nothing outside this process).
//
// To put the Postgres stores through the same checks, point it at a database that's there to be thrown away
// (it makes the lm_ tables and leaves rows in them):
//   PGSSLMODE=disable LM_TEST_DATABASE_URL=postgres://localhost:5432/scratch node lastmile/friends.test.js

const assert = require('assert/strict');
const crypto = require('crypto');
const { createApp } = require('./app');
const daily = require('./daily');
const friends = require('./friends');

const DB = process.env.LM_TEST_DATABASE_URL || '';
// (Against a database, phones are new each run, so an earlier run's rows aren't in the way.)
const SALT = DB ? crypto.randomBytes(4).toString('hex') : 'friends-test';
const devices = [];
// Phone n's secret id: nothing like it may ever come back in a response.
const dev = (n) => {
  const d = crypto.createHash('md5').update(`${SALT}-${n}`).digest('hex');
  if (!devices.includes(d)) devices.push(d);
  return d;
};
const CODE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/;
const TODAY = '2026-12-21';
const YESTERDAY = '2026-12-20';
const HOUR = 3_600_000;

async function main() {
  // The server's clock, moved by hand: the bell is all about what came after what.
  let clock = Date.parse(`${TODAY}T12:00:00Z`);
  const tick = (ms = 1000) => { clock += ms; return clock; };
  const stores = () => {
    const dailyStore = DB ? daily.createPgStore({ url: DB }) : daily.createMemoryStore();
    const friendsStore = DB ? friends.createPgStore({ pool: dailyStore.pool }) : friends.createMemoryStore();
    return { dailyStore, friendsStore };
  };
  const app = createApp({ isProduction: false, ...stores(), now: () => clock, perIpHour: 10, perIpDay: 30, perDay: 300, friendsPerIpHour: 100000, dailyPerIpHour: 100000 });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const said = []; // everything any route answered, to look through for device ids at the end
  const send = async (url, body) => {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const text = await res.text();
    said.push(text);
    return { status: res.status, body: JSON.parse(text) };
  };
  const call = (path, n, body = {}) => send(`${base}/friends/${path}`, { device: dev(n), ...body });
  // Phone n's daily result for a day.
  const result = (n, day, over = {}) => send(`${base}/daily`, {
    device: dev(n), day, version: 'v0.8 (41)', solved: true, score: 150, secs: 24.5, tries: 1, tiles: 14, undos: 0, badges: ['delivered'], ...over,
  });
  const miss = { solved: false, score: 0, tries: 6, badges: [] };
  const open = { solved: false, open: true, score: 0, badges: [] };
  // Phone n's profile, named.
  const join = async (n, name) => (await call('me', n, { name })).body;
  const add = (n, code) => call('add', n, { code });

  let failed = 0;
  const check = async (name, fn) => {
    try {
      await fn();
      console.log(`ok    ${name}`);
    } catch (err) {
      failed += 1;
      console.log(`FAIL  ${name}: ${err.message}`);
    }
  };

  // Phones: 1 Ada, 2 Bo, 3 Cy, 4 Di, 5 Eve (nobody's friend), 6 Flo, 7 Gus.
  let ada;
  await check('a first ask makes a code and a name', async () => {
    const { status, body } = await call('me', 1);
    assert.equal(status, 200);
    assert.match(body.code, CODE);
    assert.equal(body.name, `Driver ${body.code.slice(0, 3)}`);
    assert.deepEqual(body.world, { own: [], on: [], streak: 0 });
    assert.equal(body.friends, 0);
    assert.deepEqual(Object.keys(body).sort(), ['code', 'friends', 'name', 'world']);
    assert.equal((await call('me', 1)).body.code, body.code); // (the same one every time after)
    ada = body;
  });
  await check('codes are well formed and all different', async () => {
    for (let i = 0; i < 500; i += 1) assert.match(friends.newCode(), CODE);
    const codes = new Set([ada.code]);
    for (let n = 100; n < 130; n += 1) codes.add((await call('me', n)).body.code);
    assert.equal(codes.size, 31);
  });
  await check('a code somebody has is tried again', async () => {
    const [taken, free] = [friends.newCode(), friends.newCode()];
    const made = [taken, taken, taken, free];
    const { dailyStore, friendsStore } = stores();
    const direct = friends.createFriends({ store: friendsStore, dailyStore, code: () => made.shift() });
    assert.equal((await direct.me({ device: dev(200) })).body.code, taken);
    assert.equal((await direct.me({ device: dev(201) })).body.code, free);
    assert.equal(made.length, 0);
  });
  await check('a name is cleaned', async () => {
    assert.equal((await call('me', 1, { name: '  A\u0007da \n' })).body.name, 'Ada');
    assert.equal((await call('me', 1)).body.name, 'Ada'); // (not given: kept)
    assert.equal((await call('me', 5, { name: 'An extremely long name indeed' })).body.name, 'An extremely lon');
    const eve = (await call('me', 5, { name: ' \u200B ' })).body; // (nothing left: back to the first one)
    assert.equal(eve.name, `Driver ${eve.code.slice(0, 3)}`);
    assert.equal((await call('me', 5, { name: 7 })).status, 400);
    assert.equal((await call('me', 5, { name: 'Eve' })).body.name, 'Eve');
  });
  await check('a world is cleaned', async () => {
    const sent = { own: ['van_red', 'BAD ID', 7, 'x'.repeat(25), 'van_red', 'cone_2'], on: ['van_red', null], streak: 5, extra: { big: 'thing' } };
    assert.deepEqual((await call('me', 1, { world: sent })).body.world, { own: ['van_red', 'cone_2'], on: ['van_red'], streak: 5 });
    assert.deepEqual((await call('me', 1)).body.world, { own: ['van_red', 'cone_2'], on: ['van_red'], streak: 5 }); // (kept)
    const many = Array.from({ length: 50 }, (_, i) => `thing_${i}`);
    const cut = (await call('me', 5, { world: { own: many, on: 'no', streak: -3 } })).body.world;
    assert.deepEqual(cut, { own: many.slice(0, 40), on: [], streak: 0 });
    // (The longest ids there can be, both lists full: over 2 KB, so the ends go.)
    const long = Array.from({ length: 40 }, (_, i) => `${'y'.repeat(22)}${String(i).padStart(2, '0')}`);
    const big = (await call('me', 5, { world: { own: long, on: long, streak: 1 } })).body.world;
    assert.ok(JSON.stringify(big).length <= 2048);
    assert.ok(big.own.length + big.on.length >= 70);
    assert.equal((await call('me', 5, { world: ['van_red'] })).status, 400);
    assert.equal((await call('me', 5, { world: 'red' })).status, 400);
    await call('me', 5, { world: {} });
  });
  await check('bad input is refused', async () => {
    for (const path of ['me', 'add', 'remove', 'notify', 'board', 'run', 'run/save', 'react', 'bell']) {
      assert.equal((await send(`${base}/friends/${path}`, { device: 'nope' })).status, 400, path);
      assert.equal((await send(`${base}/friends/${path}`, [1])).status, 400, path);
    }
    assert.equal((await call('board', 1, { day: '21/12/2026' })).status, 400);
    assert.equal((await call('add', 1, { code: 'ABC' })).status, 400);
    assert.equal((await call('add', 1, { code: 'ABCDE1' })).status, 400); // (no 1 in a code)
    assert.equal((await call('add', 1, {})).status, 400);
    assert.equal((await call('bell', 1, { since: 'lately' })).status, 400);
  });

  let bo;
  await check('adding is mutual, and adding again changes nothing', async () => {
    bo = await join(2, 'Bo');
    const typed = ` ${bo.code.slice(0, 3).toLowerCase()}-${bo.code.slice(3).toLowerCase()} `; // (as people type them)
    const { status, body } = await add(1, typed);
    assert.equal(status, 200);
    assert.deepEqual(body, { ok: true, friend: { code: bo.code, name: 'Bo' } });
    assert.equal((await call('me', 1)).body.friends, 1);
    assert.equal((await call('me', 2)).body.friends, 1);
    assert.deepEqual((await add(1, bo.code)).body, { ok: true, friend: { code: bo.code, name: 'Bo' } });
    assert.deepEqual((await add(2, ada.code)).body, { ok: true, friend: { code: ada.code, name: 'Ada' } });
    assert.equal((await call('me', 1)).body.friends, 1);
    assert.equal((await call('me', 2)).body.friends, 1);
  });
  let nobody;
  await check('your own code and an unknown code', async () => {
    const mine = await add(1, ada.code);
    assert.equal(mine.status, 400);
    assert.ok(mine.body.error);
    nobody = friends.newCode();
    const unknown = await add(1, nobody);
    assert.equal(unknown.status, 404);
    assert.ok(unknown.body.error);
  });
  let cy;
  await check('adding makes a player of a phone that had none', async () => {
    assert.equal((await add(3, ada.code)).status, 200);
    cy = (await call('me', 3)).body;
    assert.equal(cy.friends, 1);
    cy = await join(3, 'Cy');
  });
  await check('60 friends is the most, on either side', async () => {
    const { dailyStore, friendsStore } = stores();
    const direct = friends.createFriends({ store: friendsStore, dailyStore });
    const popular = (await direct.me({ device: dev(300) })).body;
    for (let n = 301; n <= 360; n += 1) await direct.add({ device: dev(n), code: popular.code });
    assert.equal((await direct.me({ device: dev(300) })).body.friends, 60);
    await assert.rejects(direct.add({ device: dev(361), code: popular.code }), (err) => err instanceof friends.BadFriend && err.status === 400);
    const other = (await direct.me({ device: dev(362) })).body;
    await assert.rejects(direct.add({ device: dev(300), code: other.code }), (err) => err instanceof friends.BadFriend && err.status === 400);
    assert.equal((await direct.add({ device: dev(301), code: popular.code })).body.ok, true); // (already friends: still fine)
    said.push(JSON.stringify([popular, other]));
  });

  // Ada is friends with everyone but Eve; the others only with Ada (so far).
  let di;
  let flo;
  let gus;
  await check('notify modes', async () => {
    di = await join(4, 'Di');
    flo = await join(6, 'Flo');
    gus = await join(7, 'Gus');
    for (const p of [di, flo, gus]) assert.equal((await add(1, p.code)).status, 200);
    assert.deepEqual((await call('notify', 1, { code: bo.code, mode: 'big' })).body, { ok: true, mode: 'big' });
    assert.equal((await call('notify', 1, { code: bo.code, mode: 'loud' })).status, 400);
    assert.equal((await call('notify', 1, { code: bo.code })).status, 400);
    const eve = (await call('me', 5)).body;
    assert.equal((await call('notify', 1, { code: eve.code, mode: 'none' })).status, 403);
    assert.equal((await call('notify', 1, { code: nobody, mode: 'none' })).status, 404);
    const mine = (await call('board', 1, { day: TODAY })).body.rows;
    assert.equal(mine.find((r) => r.code === bo.code).notify, 'big');
    assert.equal(mine.find((r) => r.code === cy.code).notify, 'all');
    // (It's Ada's setting for Bo: Bo's for Ada is its own.)
    assert.equal((await call('board', 2, { day: TODAY })).body.rows.find((r) => r.code === ada.code).notify, 'all');
  });

  await check('the board before playing: locked, and nobody has a result', async () => {
    const { status, body } = await call('board', 1, { day: TODAY });
    assert.equal(status, 200);
    assert.equal(body.day, TODAY);
    assert.deepEqual(body.me, { code: ada.code, name: 'Ada' });
    assert.equal(body.unlocked, false);
    assert.deepEqual(body.rows.map((r) => r.name), ['Ada', 'Bo', 'Cy', 'Di', 'Flo', 'Gus']); // (all "none": by name)
    assert.deepEqual(body.rows[0], {
      code: ada.code, name: 'Ada', me: true, notify: '', streak: 0, best: 0, freezes: 0,
      world: { own: ['van_red', 'cone_2'], on: ['van_red'], streak: 5 },
      state: 'none', score: 0, secs: 0, tries: 0, badges: [], has_run: false, reactions: 0,
    });
    assert.equal(body.rows[1].me, false);
    await result(1, TODAY, open);
    const started = (await call('board', 1, { day: TODAY })).body;
    assert.equal(started.unlocked, false); // (started isn't finished)
    assert.equal(started.rows[0].state, 'open');
    assert.equal(started.rows[0].name, 'Ada');
  });
  await check('the board: order, states and unlocked', async () => {
    await result(2, TODAY, { score: 150, secs: 20 });
    await result(3, TODAY, miss);
    await result(4, TODAY, open);
    await result(1, TODAY, { score: 150, secs: 30, tries: 2, badges: ['delivered', 'tidy'], streak: 4, best: 9, freezes: 2 });
    let body = (await call('board', 1, { day: TODAY })).body;
    assert.equal(body.unlocked, true);
    // Bo and Ada both scored 150, Bo quicker; then the miss, the one still playing, and the two with nothing.
    assert.deepEqual(body.rows.map((r) => [r.name, r.state]), [['Bo', 'solved'], ['Ada', 'solved'], ['Cy', 'missed'], ['Di', 'open'], ['Flo', 'none'], ['Gus', 'none']]);
    const mine = body.rows[1];
    assert.deepEqual([mine.me, mine.score, mine.secs, mine.tries, mine.badges], [true, 150, 30, 2, ['delivered', 'tidy']]);
    assert.deepEqual([mine.streak, mine.best, mine.freezes], [4, 9, 2]); // (the phone's own count, as /testers shows it)
    assert.deepEqual([body.rows[0].streak, body.rows[0].best], [1, 1]);
    assert.deepEqual([body.rows[2].score, body.rows[2].tries, body.rows[2].streak], [0, 6, 0]);
    await result(7, TODAY, { score: 200, secs: 99 });
    body = (await call('board', 1, { day: TODAY })).body;
    assert.deepEqual(body.rows.map((r) => r.name), ['Gus', 'Bo', 'Ada', 'Cy', 'Di', 'Flo']); // (score before time)
    // Di has only Ada, and is still playing.
    body = (await call('board', 4, { day: TODAY })).body;
    assert.equal(body.unlocked, false);
    assert.deepEqual(body.rows.map((r) => [r.name, r.me, r.state]), [['Ada', false, 'solved'], ['Di', true, 'open']]);
    // A miss is finished too.
    assert.equal((await call('board', 3, { day: TODAY })).body.unlocked, true);
    // Another day is its own.
    body = (await call('board', 1, { day: '2026-12-01' })).body;
    assert.equal(body.unlocked, false);
    assert.ok(body.rows.every((r) => r.state === 'none'));
  });

  const recording = { v: 1, seed: 'abc', moves: [[1, 2], [3, 4]], notes: { text: 'caf\u00e9 \u0000 ok', big: 12345678901 } };
  await check('a run is locked until your own day is over, then open', async () => {
    await result(2, YESTERDAY, { score: 180, secs: 41.5, tries: 3, badges: ['delivered', 'perfect'] });
    assert.deepEqual((await call('run/save', 2, { day: YESTERDAY, run: recording })).body, { ok: true });
    let res = await call('run', 1, { code: bo.code, day: YESTERDAY });
    assert.equal(res.status, 403);
    assert.equal(res.body.locked, true);
    assert.ok(res.body.error);
    assert.equal(res.body.run, undefined);
    await result(1, YESTERDAY, open);
    res = await call('run', 1, { code: bo.code, day: YESTERDAY });
    assert.deepEqual([res.status, res.body.locked], [403, true]); // (started isn't finished)
    await result(1, YESTERDAY, miss);
    res = await call('run', 1, { code: bo.code.toLowerCase(), day: YESTERDAY });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      code: bo.code, name: 'Bo', world: { own: [], on: [], streak: 0 }, streak: 2, best: 2,
      state: 'solved', score: 180, secs: 41.5, tries: 3, badges: ['delivered', 'perfect'], run: recording, reactions: [],
    });
    const board = (await call('board', 1, { day: YESTERDAY })).body.rows;
    assert.equal(board.find((r) => r.code === bo.code).has_run, true);
    assert.equal(board.find((r) => r.me).has_run, false);
  });
  await check('your own run is yours to watch whenever', async () => {
    await call('run/save', 4, { day: TODAY, run: { v: 1, moves: [] } });
    const res = await call('run', 4, { code: di.code, day: TODAY }); // (Di is still playing)
    assert.equal(res.status, 200);
    assert.equal(res.body.state, 'open');
    assert.deepEqual(res.body.run, { v: 1, moves: [] });
  });
  await check('someone who isn\'t a friend is refused', async () => {
    await result(5, YESTERDAY);
    const res = await call('run', 5, { code: bo.code, day: YESTERDAY });
    assert.equal(res.status, 403);
    assert.equal(res.body.locked, undefined);
    assert.equal(res.body.run, undefined);
    assert.equal((await call('react', 5, { code: bo.code, day: YESTERDAY, kind: 'clap' })).status, 403);
    assert.equal((await call('run', 1, { code: nobody, day: YESTERDAY })).status, 404);
    assert.equal((await call('run', 150, { code: bo.code, day: YESTERDAY })).status, 403); // (a phone with no player at all)
  });
  await check('no recording says so', async () => {
    const res = await call('run', 1, { code: cy.code, day: TODAY });
    assert.equal(res.status, 404);
    assert.equal(res.body.none, true);
    const own = await call('run', 1, { code: ada.code, day: '2026-12-01' });
    assert.deepEqual([own.status, own.body.none], [404, true]);
  });
  await check('saving a run: no profile, bad ones, and replacing', async () => {
    const res = await call('run/save', 151, { day: TODAY, run: { v: 1 } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: false, reason: 'no profile' });
    // (Nothing was kept, and it didn't make them a player on the quiet.)
    const made = (await call('me', 151)).body;
    assert.deepEqual((await call('run', 151, { code: made.code, day: TODAY })).body.none, true);
    assert.equal((await call('run/save', 1, { day: TODAY, run: [1, 2] })).status, 400);
    assert.equal((await call('run/save', 1, { day: TODAY, run: 'moves' })).status, 400);
    assert.equal((await call('run/save', 1, { day: TODAY })).status, 400);
    assert.equal((await call('run/save', 1, { day: 'today', run: {} })).status, 400);
    assert.equal((await call('run/save', 1, { day: TODAY, run: { pad: 'x'.repeat(66000) } })).status, 400);
    assert.equal((await call('run/save', 1, { day: TODAY, run: { pad: 'x'.repeat(60000) } })).status, 200);
    assert.equal((await call('run/save', 1, { day: TODAY, run: { v: 2 } })).status, 200);
    assert.deepEqual((await call('run', 1, { code: ada.code, day: TODAY })).body.run, { v: 2 });
  });

  await check('reactions: add, replace, take back, and others see them', async () => {
    tick();
    let res = await call('react', 1, { code: bo.code, day: YESTERDAY, kind: 'clap' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true, reactions: [{ code: ada.code, name: 'Ada', kind: 'clap', at: clock, mine: true }] });
    // Cy, a friend of Bo's too now, with yesterday done: sees Ada's, and adds one.
    await add(3, bo.code);
    await result(3, YESTERDAY);
    res = await call('run', 3, { code: bo.code, day: YESTERDAY });
    assert.deepEqual(res.body.reactions, [{ code: ada.code, name: 'Ada', kind: 'clap', at: clock, mine: false }]);
    const first = clock;
    tick();
    res = await call('react', 3, { code: bo.code, day: YESTERDAY, kind: 'fire' });
    assert.deepEqual(res.body.reactions, [
      { code: ada.code, name: 'Ada', kind: 'clap', at: first, mine: false },
      { code: cy.code, name: 'Cy', kind: 'fire', at: clock, mine: true },
    ]);
    // One each: another from Ada replaces her first.
    tick();
    res = await call('react', 1, { code: bo.code, day: YESTERDAY, kind: 'wow' });
    assert.deepEqual(res.body.reactions.map((r) => [r.name, r.kind, r.mine]), [['Cy', 'fire', false], ['Ada', 'wow', true]]);
    // Bo sees both on his own run, and the board counts them.
    res = await call('run', 2, { code: bo.code, day: YESTERDAY });
    assert.deepEqual(res.body.reactions.map((r) => [r.name, r.kind, r.mine]), [['Cy', 'fire', false], ['Ada', 'wow', false]]);
    assert.equal((await call('board', 1, { day: YESTERDAY })).body.rows.find((r) => r.code === bo.code).reactions, 2);
    assert.equal((await call('board', 1, { day: TODAY })).body.rows.find((r) => r.code === bo.code).reactions, 0);
    res = await call('react', 1, { code: bo.code, day: YESTERDAY, kind: '' });
    assert.deepEqual(res.body, { ok: true, reactions: [{ code: cy.code, name: 'Cy', kind: 'fire', at: first + 1000, mine: false }] });
    assert.equal((await call('react', 1, { code: bo.code, day: YESTERDAY, kind: '' })).status, 200); // (nothing to take back: fine)
  });
  await check('reactions: who may, and what', async () => {
    assert.equal((await call('react', 1, { code: bo.code, day: YESTERDAY, kind: 'Not Good!' })).status, 400);
    assert.equal((await call('react', 1, { code: bo.code, day: YESTERDAY })).status, 400);
    assert.equal((await call('react', 2, { code: bo.code, day: YESTERDAY, kind: 'clap' })).status, 400); // (your own)
    assert.equal((await call('react', 1, { code: nobody, day: YESTERDAY, kind: 'clap' })).status, 404);
    // Di, Bo's friend now, hasn't played yesterday's: no spoilers.
    await add(4, bo.code);
    const res = await call('react', 4, { code: bo.code, day: YESTERDAY, kind: 'clap' });
    assert.deepEqual([res.status, res.body.locked], [403, true]);
  });

  await check('removing a friend goes both ways', async () => {
    assert.deepEqual((await call('remove', 3, { code: bo.code })).body, { ok: true });
    assert.equal((await call('me', 3)).body.friends, 1);
    assert.ok(!(await call('board', 2, { day: YESTERDAY })).body.rows.some((r) => r.code === cy.code));
    assert.ok(!(await call('board', 3, { day: YESTERDAY })).body.rows.some((r) => r.code === bo.code));
    assert.equal((await call('run', 3, { code: bo.code, day: YESTERDAY })).status, 403);
    assert.equal((await call('notify', 2, { code: cy.code, mode: 'none' })).status, 403);
    // (What Cy left on Bo's run went with the friendship.)
    assert.deepEqual((await call('run', 2, { code: bo.code, day: YESTERDAY })).body.reactions, []);
    assert.deepEqual((await call('remove', 3, { code: bo.code })).body, { ok: true }); // (again: fine)
    assert.equal((await call('remove', 3, { code: nobody })).status, 404);
    assert.equal((await call('me', 1)).body.friends, 5); // (Ada's are as they were)
  });

  // The bell. Pat (10) listens to Quin (11) for everything, Ray (12) for the big things, Sam (13) not at all.
  // Quin added Pat; Pat added the other two.
  await check('the bell: all, big, none, and since', async () => {
    const pat = await join(10, 'Pat');
    const quin = await join(11, 'Quin');
    const ray = await join(12, 'Ray');
    const sam = await join(13, 'Sam');
    const empty = await call('bell', 10);
    assert.deepEqual(empty.body, { now: clock, items: [] });
    const start = clock;
    const times = {};
    times.added = tick();
    await add(11, pat.code);
    tick();
    await add(10, ray.code);
    await add(10, sam.code);
    await call('notify', 10, { code: ray.code, mode: 'big' });
    await call('notify', 10, { code: sam.code, mode: 'none' });
    times.quin = tick();
    await result(11, TODAY, { score: 170 }); // all: told
    tick();
    await result(12, TODAY, { score: 190 }); // big, an ordinary solve: not told
    times.rayMiss = tick();
    await result(12, YESTERDAY, miss); // big, a miss: told
    times.rayPerfect = tick();
    await result(12, '2026-12-19', { score: 210, badges: ['delivered', 'perfect'] }); // big, a perfect: told
    tick();
    await result(13, TODAY, { badges: ['perfect'] }); // none: never
    await result(13, YESTERDAY, miss);
    await result(11, YESTERDAY, open); // still playing: not a result yet
    await result(11, '2026-12-10', { score: 120 }); // an old day played late: not news
    // Quin reacts to Pat's run of today.
    await result(10, TODAY);
    await call('run/save', 10, { day: TODAY, run: { v: 1 } });
    times.reaction = tick();
    assert.equal((await call('react', 11, { code: pat.code, day: TODAY, kind: 'clap' })).status, 200);
    tick();

    let { status, body } = await call('bell', 10);
    assert.equal(status, 200);
    assert.equal(body.now, clock);
    assert.deepEqual(body.items, [
      { type: 'reaction', code: quin.code, name: 'Quin', kind: 'clap', day: TODAY, at: times.reaction },
      { type: 'result', code: ray.code, name: 'Ray', day: '2026-12-19', state: 'solved', score: 210, perfect: true, at: times.rayPerfect },
      { type: 'result', code: ray.code, name: 'Ray', day: YESTERDAY, state: 'missed', score: 0, perfect: false, at: times.rayMiss },
      { type: 'result', code: quin.code, name: 'Quin', day: TODAY, state: 'solved', score: 170, perfect: false, at: times.quin },
      { type: 'friend', code: quin.code, name: 'Quin', at: times.added },
    ]);
    // Since: only what came after.
    assert.deepEqual((await call('bell', 10, { since: start })).body.items.length, 5);
    assert.deepEqual((await call('bell', 10, { since: times.quin })).body.items.map((i) => i.type), ['reaction', 'result', 'result']);
    assert.deepEqual((await call('bell', 10, { since: times.rayPerfect })).body.items.map((i) => i.type), ['reaction']);
    assert.deepEqual((await call('bell', 10, { since: body.now })).body.items, []);
    // The same result sent again later isn't news again; a miss turned into a solve is.
    const before = clock;
    tick();
    await result(11, TODAY, { score: 170 });
    assert.deepEqual((await call('bell', 10, { since: before })).body.items, []);
    await call('notify', 10, { code: ray.code, mode: 'all' });
    const turned = tick();
    await result(12, YESTERDAY, { score: 140 });
    assert.deepEqual((await call('bell', 10, { since: before })).body.items, [
      { type: 'result', code: ray.code, name: 'Ray', day: YESTERDAY, state: 'solved', score: 140, perfect: false, at: turned },
    ]);
    // Ray was added by Pat, so Ray hears of it; Ray listens to Pat for everything.
    body = (await call('bell', 12)).body;
    assert.deepEqual(body.items.map((i) => [i.type, i.name]), [['result', 'Pat'], ['friend', 'Pat']]);
    // A phone with no player has nothing, and isn't made one.
    assert.deepEqual((await call('bell', 152)).body, { now: clock, items: [] });
    assert.deepEqual((await call('run/save', 152, { day: TODAY, run: {} })).body, { ok: false, reason: 'no profile' });
  });
  await check('the bell: news older than three days is left out', async () => {
    tick(5 * 24 * HOUR);
    assert.deepEqual((await call('bell', 10)).body.items.map((i) => i.type), ['reaction', 'friend']);
    tick(-5 * 24 * HOUR);
  });
  await check('the bell holds 50 at most, newest first', async () => {
    const { dailyStore, friendsStore } = stores();
    let t = clock;
    const direct = friends.createFriends({ store: friendsStore, dailyStore, now: () => t });
    const star = (await direct.me({ device: dev(400) })).body;
    for (let n = 401; n <= 455; n += 1) {
      t += 10;
      await direct.add({ device: dev(n), code: star.code });
    }
    const { body } = await direct.bell({ device: dev(400) });
    said.push(JSON.stringify(body));
    assert.equal(body.items.length, 50);
    assert.equal(body.items[0].at, t);
    assert.ok(body.items.every((item, i) => i === 0 || item.at < body.items[i - 1].at));
  });

  await check('each phone gets only so many an hour', async () => {
    const small = createApp({ isProduction: false, ...stores(), friendsPerDeviceHour: 3, runSavesPerDeviceHour: 2 });
    const srv = small.listen(0);
    const url = `http://127.0.0.1:${srv.address().port}/friends`;
    try {
      for (let i = 0; i < 3; i += 1) assert.equal((await send(`${url}/me`, { device: dev(500) })).status, 200);
      assert.equal((await send(`${url}/me`, { device: dev(500) })).status, 429);
      assert.equal((await send(`${url}/me`, { device: dev(501) })).status, 200); // (another phone is its own)
      assert.equal((await send(`${url}/bell`, { device: dev(500) })).status, 200); // (and so is another kind of route)
      for (let i = 0; i < 2; i += 1) assert.equal((await send(`${url}/run/save`, { device: dev(500), day: TODAY, run: {} })).status, 200);
      assert.equal((await send(`${url}/run/save`, { device: dev(500), day: TODAY, run: {} })).status, 429);
    } finally {
      srv.close();
    }
  });
  await check('with nowhere to keep them, friends are off', async () => {
    const off = createApp({ isProduction: true });
    const srv = off.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${srv.address().port}/friends/me`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-forwarded-proto': 'https' }, body: JSON.stringify({ device: dev(1) }) });
      assert.equal(res.status, 503);
      assert.ok((await res.json()).error);
    } finally {
      srv.close();
    }
  });

  await check('no response anywhere has a device id in it', async () => {
    assert.ok(said.length > 200 && devices.length > 100);
    const all = said.join('\n').toLowerCase();
    for (const d of devices) {
      // (Nor a piece of one: the stats page's short form is the first 8.)
      for (const piece of [d, d.slice(0, 8), d.slice(-8)]) {
        const where = said.find((s) => s.toLowerCase().includes(piece));
        assert.equal(where, undefined, `a device id came back in ${String(where).slice(0, 60)}...`);
      }
    }
    assert.ok(all.includes(ada.code.toLowerCase())); // (it did look at something)
  });

  server.close();
  console.log(failed ? `${failed} FAILED` : 'friends: all ok');
  process.exit(failed ? 1 : 0);
}

main();
