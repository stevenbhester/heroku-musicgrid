// Checks Last Mile's daily results routes on an in-memory store: node lastmile/daily.test.js
// (no database, nothing outside this process).

const assert = require('assert/strict');
const { createApp } = require('./app');
const daily = require('./daily');

const hex = (n) => n.toString(16).padStart(32, '0');
const result = (n, over = {}) => ({
  device: hex(n), day: '2026-11-15', version: 'v0.7 (24)', solved: true, score: 150, secs: 24.5, tries: 1,
  tiles: 14, undos: 0, badges: ['delivered', 'first_try'], ...over,
});

async function main() {
  const app = createApp({ isProduction: false, dailyStore: daily.createMemoryStore(), perIpHour: 10, perIpDay: 30, perDay: 300 });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body) => fetch(`${base}/daily`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const stats = (day) => fetch(`${base}/daily/stats?day=${day}`).then(async (r) => ({ status: r.status, body: await r.json() }));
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

  await check('a result is taken', async () => assert.equal((await post(result(1))).status, 201));
  await check('a bad one is refused', async () => {
    assert.equal((await post(result(2, { device: 'nope' }))).status, 400);
    assert.equal((await post(result(2, { day: '15/11/2026' }))).status, 400);
    assert.equal((await post(result(2, { badges: ['Not A Name!'] }))).status, 400);
    assert.equal((await post(result(2, { score: -5 }))).status, 400);
  });
  await check('a miss, then a solve, replaces it', async () => {
    assert.equal((await post(result(3, { solved: false, score: 0, tries: 6 }))).status, 201);
    assert.equal((await post(result(3, { score: 210, tries: 2 }))).status, 201);
  });
  await check('a solve is never replaced by a miss', async () => {
    assert.equal((await post(result(1, { solved: false, score: 0 }))).status, 200);
  });
  await post(result(4, { solved: false, score: 0, tries: 6 }));
  // (A day that's been started and isn't over: taken, and not one of the day's players.)
  await check('an open day is taken, and never replaces a finished one', async () => {
    assert.equal((await post(result(5, { solved: false, open: true, score: 0 }))).status, 201);
    assert.equal((await post(result(4, { solved: false, open: true, score: 0, tries: 1 }))).status, 200);
    assert.equal((await post(result(2, { open: 'yes' }))).status, 400);
    assert.equal((await post(result(2, { streak: -1 }))).status, 400);
  });
  await check('today\'s numbers', async () => {
    const { status, body } = await stats('2026-11-15');
    assert.equal(status, 200);
    assert.equal(body.players, 3); // (not the open one)
    assert.equal(body.solved, 2);
    assert.equal(body.scoreAvg, 180);
    assert.deepEqual(body.scores, { 150: 1, 210: 1 });
    assert.deepEqual(body.secs, { 20: 2 });
    assert.deepEqual(body.tries, { 1: 1, 2: 1 });
    assert.equal(body.badges.first_try, 2);
  });
  await check('another day is its own', async () => {
    const { body } = await stats('2026-11-14');
    assert.equal(body.players, 0);
  });
  await check('a bad day is refused', async () => assert.equal((await stats('yesterday')).status, 400));

  // Streaks, as the stats page gets them: rows as [day of December, kind] with kind s (solved), x (played,
  // not solved), p (still open); `own` adds the phone's own counts to a row.
  const rows = (list) => list.map(([d, kind, own = {}]) => ({ device: hex(9), day: `2026-12-${String(d).padStart(2, '0')}`, solved: kind === 's', open: kind === 'p', ...own }));
  const at = (list, today) => daily.streakOf(rows(list), `2026-12-${String(today).padStart(2, '0')}`);
  await check('a streak counts solved days in a row', async () => {
    const s = at([[1, 's'], [2, 's'], [3, 's']], 3);
    assert.equal(s.streak, 3);
    assert.equal(s.best, 3);
    assert.equal(s.today, 'solved');
    assert.equal(s.week, '----sss');
  });
  await check('a day played and not solved keeps it', async () => {
    const s = at([[1, 's'], [2, 's'], [3, 'x']], 3);
    assert.equal(s.streak, 2);
    assert.equal(s.today, 'missed');
    assert.equal(at([[1, 's'], [2, 'x'], [3, 's']], 3).streak, 2);
    assert.equal(at([[1, 's'], [2, 'p']], 2).today, 'playing');
  });
  await check('a day with nothing ends it, once it is surely over', async () => {
    assert.equal(at([[1, 's'], [2, 's'], [4, 's']], 4).streak, 1);
    assert.equal(at([[1, 's'], [2, 's']], 3).streak, 2); // today: still to play
    assert.equal(at([[1, 's'], [2, 's']], 4).streak, 2); // yesterday may not be over on the phone
    assert.equal(at([[1, 's'], [2, 's']], 5).streak, 0);
    assert.equal(at([[1, 's'], [2, 's']], 5).best, 2);
  });
  await check('a freeze covers a missed day', async () => {
    const s = at([[1, 's', { streak: 1, freezes: 1 }], [3, 's']], 3);
    assert.equal(s.streak, 2);
    assert.equal(s.freezes, 0);
    assert.equal(s.week, '----sfs');
    assert.equal(at([[1, 's', { streak: 1, freezes: 1 }], [4, 's']], 4).streak, 1);
  });
  await check('the phone\'s own count is believed', async () => {
    const s = at([[1, 's'], [2, 's', { streak: 9, best: 12, freezes: 2 }]], 2);
    assert.equal(s.streak, 9);
    assert.equal(s.best, 12);
    assert.equal(s.freezes, 2);
  });
  await check('the stats page gets everyone\'s', async () => {
    const admin = createApp({ isProduction: false, dailyStore: daily.createMemoryStore(), ratingsStore: require('./ratings').createMemoryStore(), adminKey: 'k'.repeat(24) });
    const srv = admin.listen(0);
    const url = `http://127.0.0.1:${srv.address().port}`;
    await fetch(`${url}/daily`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(result(7, { day: new Date().toISOString().slice(0, 10) })) });
    const res = await fetch(`${url}/testers`, { headers: { 'x-admin-key': 'k'.repeat(24) } });
    const body = await res.json();
    srv.close();
    assert.equal(res.status, 200);
    assert.equal(body.daily[hex(7).slice(0, 8)].streak, 1);
    assert.equal(body.daily[hex(7).slice(0, 8)].today, 'solved');
  });

  server.close();
  console.log(failed ? `${failed} FAILED` : 'daily: all ok');
  process.exit(failed ? 1 : 0);
}

main();
