// Checks Last Mile's milestone notes routes on in-memory stores: node lastmile/notes.test.js
// (no database, nothing outside this process).
//
// To put the Postgres stores through the same checks, point it at a database that's there to be thrown away
// (it makes the lm_ tables and leaves rows in them):
//   PGSSLMODE=disable LM_TEST_DATABASE_URL=postgres://localhost:5432/scratch node lastmile/notes.test.js

const assert = require('assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createApp } = require('./app');
const daily = require('./daily');
const friends = require('./friends');
const notes = require('./notes');

const DB = process.env.LM_TEST_DATABASE_URL || '';
// (Against a database, phones are new each run, so an earlier run's notes aren't theirs.)
const SALT = DB ? crypto.randomBytes(4).toString('hex') : 'notes-test';
const devices = [];
// Phone n's secret id: nothing like it may ever come back in a response.
const dev = (n) => {
  const d = crypto.createHash('md5').update(`${SALT}-${n}`).digest('hex');
  if (!devices.includes(d)) devices.push(d);
  return d;
};
const NOTE_KEYS = ['gift', 'id', 'mature', 'mine', 'nth', 'taken', 'tpl', 'words'];
const BOARD_KEYS = ['claimed', 'count', 'hidden_mine', 'mark', 'mine', 'notes'];
const ADMIN_KEYS = ['createdAt', 'gift', 'hidden', 'id', 'mark', 'mature', 'nth', 'reports', 'taken', 'tpl', 'words'];
// Three clean words, and three that are only for the over 18s (two off the game's mature lists, one off no list).
const WORDS = ['bake', 'badger', 'brave'];
const RUDE = ['spank', 'yeet', 'well-oiled'];
const KEY = 'the-admin-key-for-this-test';
const START = Date.parse('2026-12-21T12:00:00Z');

async function main() {
  // The server's clock, a second on every time it's read.
  let clock = START;
  const stores = () => {
    const dailyStore = DB ? daily.createPgStore({ url: DB }) : daily.createMemoryStore();
    const friendsStore = DB ? friends.createPgStore({ pool: dailyStore.pool }) : friends.createMemoryStore();
    const notesStore = DB ? notes.createPgStore({ pool: dailyStore.pool }) : notes.createMemoryStore();
    return { dailyStore, friendsStore, notesStore };
  };
  const roomy = {
    perIpHour: 10, perIpDay: 30, perDay: 300, friendsPerIpHour: 100000, notesPerDeviceHour: 100000, friendsPerDeviceHour: 100000, ratingsReadsPerIpHour: 100000,
  };
  const app = createApp({ isProduction: false, ...stores(), ...roomy, adminKey: KEY, now: () => { clock += 1000; return clock; } });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const said = []; // everything any route answered, to look through for device ids at the end
  const ask = async (url, options) => {
    const res = await fetch(url, options);
    const text = await res.text();
    said.push(text);
    return { status: res.status, body: JSON.parse(text) };
  };
  const send = (url, body, headers = {}) => ask(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const call = (route, n, body = {}) => send(`${base}/notes/${route}`, { device: dev(n), ...body });
  const board = async (n, mark, adult) => (await call('board', n, { mark, adult })).body;
  const leave = (n, mark, over = {}) => call('leave', n, { mark, tpl: 0, words: WORDS, gift: '', ...over });
  const claim = (n, id) => call('claim', n, { id });
  const report = (n, id) => call('report', n, { id });
  const pal = (route, n, body = {}) => send(`${base}/friends/${route}`, { device: dev(n), ...body });
  // Steven's routes, with the key unless another is given.
  const adminList = (query = '', key = KEY) => ask(`${base}/notes/admin${query}`, { headers: key === null ? {} : { 'x-admin-key': key } });
  const adminDo = (what, body, key = KEY) => send(`${base}/notes/admin/${what}`, body, key === null ? {} : { 'x-admin-key': key });
  // How many notes a board had for a newcomer to see before this run (none, unless it's a database an
  // earlier run wrote to).
  const before = {};
  const had = async (mark, adult = false) => {
    const key = `${mark}|${adult}`;
    if (before[key] === undefined) before[key] = (await board(999, mark, adult)).count;
    return before[key];
  };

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

  await check('the list is the game\'s, and every word on it is one the board would take', async () => {
    assert.ok(notes.LIST.templates.length > 0);
    assert.equal(notes.SLOTS.length, notes.LIST.templates.length);
    // (Each sentence has one gap of each kind.)
    for (const kinds of notes.SLOTS) assert.deepEqual([...kinds].sort(), ['adj', 'noun', 'verb']);
    for (const kind of ['noun', 'verb', 'adj']) {
      assert.ok(notes.LIST[kind].length > 20 && notes.LIST.mature[kind].length > 20);
      for (const w of [...notes.LIST[kind], ...notes.LIST.mature[kind]]) {
        assert.match(w, /^[a-z]+(-[a-z]+)?$/);
        assert.ok(w.length >= 2 && w.length <= 16, w);
        assert.equal(notes.isBlocked(w), false, w);
      }
      for (const w of notes.LIST[kind]) assert.equal(notes.isClean(w), true);
      for (const w of notes.LIST.mature[kind]) assert.equal(notes.isClean(w), false, w);
    }
    // (Where the game's repo sits beside this one, the two copies of the list are the same.)
    const games = path.join(__dirname, '..', '..', 'drop-order', 'levels', 'note_words.json');
    if (fs.existsSync(games)) assert.deepEqual(JSON.parse(fs.readFileSync(games, 'utf8')), notes.LIST);
  });

  await check('a note is mature when any word of it isn\'t a clean one, whatever gap the word was listed for', async () => {
    assert.equal(notes.isMature(WORDS), false);
    assert.equal(notes.isMature(['badger', 'badger', 'badger']), false);
    assert.equal(notes.isMature(['brave', 'bake', 'badger']), false);
    for (let i = 0; i < 3; i += 1) assert.equal(notes.isMature(WORDS.map((w, j) => (i === j ? RUDE[j] : w))), true);
  });

  await check('a bad device, mark or adult is refused', async () => {
    for (const device of [undefined, '', 'abc', dev(1).toUpperCase(), `${dev(1)}0`, 7]) {
      assert.equal((await send(`${base}/notes/board`, { device, mark: 100 })).status, 400);
    }
    assert.equal((await send(`${base}/notes/board`, [dev(1)])).status, 400);
    for (const mark of [undefined, null, 0, -100, 50, 150, 101, 100.5, 10100, 1000000, '100', [100], true]) {
      for (const route of ['board', 'leave']) {
        const { status, body } = await call(route, 1, { mark, tpl: 0, words: WORDS, gift: '' });
        assert.equal(status, 400, `${route} took mark ${JSON.stringify(mark)}`);
        assert.ok(body.error);
      }
    }
    for (const mark of [100, 5000, 10000]) assert.equal((await call('board', 1, { mark })).status, 200);
    for (const adult of ['true', 'yes', 1, 0, [], {}]) {
      assert.equal((await call('board', 1, { mark: 100, adult })).status, 400, `adult ${JSON.stringify(adult)}`);
      assert.equal((await leave(1, 100, { adult })).status, 400, `adult ${JSON.stringify(adult)}`);
    }
    for (const adult of [true, false, null]) assert.equal((await call('board', 1, { mark: 100, adult })).status, 200);
    assert.equal((await board(1, 100, true)).mine, false);
  });

  await check('a bad sentence, word count or gift is refused', async () => {
    const top = notes.LIST.templates.length;
    for (const tpl of [undefined, null, -1, top, 0.5, '0', [0]]) assert.equal((await leave(1, 100, { tpl })).status, 400, `tpl ${JSON.stringify(tpl)}`);
    for (const words of [undefined, null, 'bake badger brave', [], ['bake', 'badger'], [...WORDS, 'bake'], ['bake', 'badger', 7], ['bake', null, 'brave'], { 0: 'bake', 1: 'badger', 2: 'brave', length: 3 }]) {
      for (const adult of [false, true]) {
        const { status, body } = await leave(1, 100, { words, adult });
        assert.equal(status, 400, `words ${JSON.stringify(words)}`);
        assert.equal(body.word, undefined);
      }
    }
    for (const gift of ['gas', 'Hint', 'hints', 1, true, ['hint'], {}]) assert.equal((await leave(1, 100, { gift })).status, 400, `gift ${JSON.stringify(gift)}`);
    assert.equal((await board(1, 100, true)).mine, false); // (none of those left anything)
  });

  await check('a word is letters and one hyphen at most, 2 to 16 long, over 18 or not', async () => {
    for (const bad of [
      '', 'a', 'x'.repeat(17), 'seventeen-letters', // too short, too long
      'call5551234', '5551234', 'b4dger', // digits
      'badger bake', 'call me', // spaces
      'last.mile', 'example.com', '@handle', '#tag', 'a/b', 'a_b', 'badger!', '<b>', "it's", // punctuation
      'a-b-c', '-badger', 'badger-', 'bad--ger', '-', '--', // more than the one hyphen, or one out of place
      'café', 'bädger', '🍆', 'badger\nbake', // not a to z
    ]) {
      for (const adult of [false, true]) {
        for (let at = 0; at < 3; at += 1) {
          const { status, body } = await leave(1, 100, { words: WORDS.map((w, i) => (i === at ? bad : w)), adult });
          assert.equal(status, 400, `${adult ? 'an adult' : 'a child'} got ${JSON.stringify(bad)} through`);
          assert.equal(body.word, bad.trim().toLowerCase());
          assert.equal('blocked' in body, false);
          assert.ok(body.error);
        }
      }
    }
    // (A very long one comes back cut short. And the longest and shortest that do fit are fine: see below.)
    assert.equal((await leave(1, 100, { words: ['bake', 'x'.repeat(500), 'brave'], adult: true })).body.word, 'x'.repeat(40));
    assert.equal((await board(1, 100, true)).mine, false);
    const fits = await leave(61, 9900, { words: ['ab', 'x'.repeat(16), 'seven-teenletter'], adult: true });
    assert.equal(fits.status, 200);
    assert.deepEqual(fits.body.note.words, ['ab', 'x'.repeat(16), 'seven-teenletter']);
  });

  await check('with over 18 off, a word that isn\'t on the clean lists is refused, and named', async () => {
    for (const [words, bad] of [
      [['bake', 'badger', 'zzz'], 'zzz'],
      [['  YEET ', 'badger', 'brave'], 'yeet'],
      [['spank', 'badger', 'brave'], 'spank'], // (on the game's mature list: still not clean)
      [['bake', 'well-oiled', 'brave'], 'well-oiled'],
      [RUDE, 'spank'], // (the first of them is the one named)
    ]) {
      for (const adult of [false, undefined, null]) {
        const { status, body } = await leave(1, 100, { words, adult });
        assert.equal(status, 400, JSON.stringify(words));
        assert.deepEqual(body, { error: 'That word isn\'t on the list.', word: bad });
      }
    }
    assert.equal((await board(1, 100, true)).mine, false);
  });

  await check('a blocked word is refused from anyone', async () => {
    assert.ok(notes.BLOCKED.exact.length > 10 && notes.BLOCKED.contains.length > 10);
    for (const w of [...notes.BLOCKED.exact, ...notes.BLOCKED.contains]) {
      assert.match(w, /^[a-z]{2,16}$/); // (so it's a word somebody could send)
      assert.equal(notes.isBlocked(w), true);
      assert.equal(notes.isBlocked(`${w[0]}-${w.slice(1)}`), true); // (a hyphen is no way round)
      assert.equal(notes.isClean(w), false);
    }
    // The ones on the 'contains' list are caught inside a longer word; the 'exact' ones aren't looked for there.
    for (const piece of notes.BLOCKED.contains) assert.equal(notes.isBlocked(`x${piece}s`), true);
    for (const innocent of ['raccoon', 'grape', 'spice', 'scrape', 'cocoon', 'flag', 'japan', 'wagon', 'mustard']) assert.equal(notes.isBlocked(innocent), false, innocent);
    // (Rude isn't blocked: that's what over 18 is for.)
    for (const w of [...RUDE, ...Object.values(notes.LIST.mature).flat()]) assert.equal(notes.isBlocked(w), false, w);
    const [exact, piece] = [notes.BLOCKED.exact[0], notes.BLOCKED.contains[0]];
    for (const bad of [exact, exact.toUpperCase(), piece, `${piece}s`, `${piece[0]}-${piece.slice(1)}`]) {
      for (const adult of [false, true]) {
        for (let at = 0; at < 3; at += 1) {
          const { status, body } = await leave(1, 100, { words: WORDS.map((w, i) => (i === at ? bad : w)), adult });
          assert.equal(status, 400);
          assert.deepEqual(body, { error: 'The board won\'t take that word.', word: bad.toLowerCase(), blocked: true });
        }
      }
    }
    assert.equal((await board(1, 100, true)).mine, false);
  });

  // Phones: 1 Ada, 2 Bo (Ada's friend), 3 Cy and 4 Di (nobody's friend).
  let adas;
  await check('a note is left, and is on the board as yours', async () => {
    const n0 = await had(100);
    const { status, body } = await leave(1, 100, { words: [' Bake', 'BADGER ', 'brave'], gift: 'hint' });
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body).sort(), ['note', 'ok']);
    assert.equal(body.ok, true);
    adas = body.note;
    assert.deepEqual(Object.keys(adas).sort(), NOTE_KEYS); // (no name: Ada has never asked for a friend code)
    assert.ok(Number.isSafeInteger(adas.id) && adas.id > 0);
    assert.deepEqual({ ...adas, id: 0 }, { id: 0, tpl: 0, words: WORDS, nth: n0 + 1, gift: 'hint', taken: false, mine: true, mature: false });
    for (const adult of [false, true]) {
      const b = await board(1, 100, adult);
      assert.deepEqual(Object.keys(b).sort(), BOARD_KEYS);
      assert.deepEqual({ ...b, notes: 0 }, { mark: 100, count: n0 + 1, mine: true, hidden_mine: false, claimed: false, notes: 0 });
      assert.deepEqual(b.notes[0], adas);
    }
  });

  await check('one note a board each, and it stays', async () => {
    const n0 = await had(100);
    for (const adult of [false, true]) {
      const again = await leave(1, 100, { tpl: 1, words: ['badger', 'brave', 'bake'], gift: 'call', adult });
      assert.equal(again.status, 409);
      assert.equal(again.body.already, true);
      assert.ok(again.body.error);
    }
    const b = await board(1, 100);
    assert.equal(b.count, n0 + 1);
    assert.deepEqual(b.notes[0], adas); // (and it's the first one still)
    // (Another board is another note. And a word needn't be the kind its gap was made for.)
    const other = await leave(1, 200, { tpl: 7, words: ['badger', 'badger', 'badger'] });
    assert.equal(other.status, 200);
    assert.deepEqual(other.body.note.words, ['badger', 'badger', 'badger']);
    assert.equal(other.body.note.gift, '');
    assert.equal(other.body.note.mature, false);
    assert.equal((await leave(1, 200)).status, 409);
  });

  await check('somebody else sees it as not theirs, with no name', async () => {
    const b = await board(3, 100);
    assert.equal(b.mine, false);
    assert.equal(b.claimed, false);
    assert.deepEqual(b.notes[0], { ...adas, mine: false });
    assert.equal('name' in b.notes[0], false);
  });

  await check('a note with no gift said has none', async () => {
    const { status, body } = await call('leave', 60, { mark: 9900, tpl: 0, words: WORDS });
    assert.equal(status, 200);
    assert.equal(body.note.gift, '');
  });

  let bos;
  await check('a friend\'s note has their name on it, and your own has yours', async () => {
    assert.equal((await pal('me', 1, { name: 'Ada' })).status, 200);
    const bo = (await pal('me', 2, { name: 'Bo' })).body;
    assert.equal((await pal('me', 3, { name: 'Cy' })).status, 200);
    // (Having a name isn't enough: Bo isn't Ada's friend yet.)
    assert.equal('name' in (await board(2, 100)).notes[0], false);
    assert.equal((await pal('add', 1, { code: bo.code })).status, 200);
    const left = await leave(2, 100, { gift: 'call' });
    assert.equal(left.status, 200);
    bos = left.body.note;
    assert.equal(bos.name, 'Bo'); // (your own, once you have a name)
    assert.deepEqual(Object.keys(bos).sort(), [...NOTE_KEYS, 'name'].sort());
    const b = await board(2, 100);
    assert.deepEqual(b.notes.slice(0, 2), [bos, { ...adas, mine: false, name: 'Ada' }]);
    const a = await board(1, 100);
    assert.deepEqual(a.notes.slice(0, 2), [{ ...adas, name: 'Ada' }, { ...bos, mine: false }]);
    // Cy has a name too, and is nobody's friend: no names either way.
    assert.equal((await leave(3, 100)).status, 200);
    const c = await board(3, 100);
    assert.equal(c.notes[0].name, 'Cy');
    assert.deepEqual(c.notes.slice(1, 3).map((n) => 'name' in n), [false, false]);
    assert.equal('name' in (await board(1, 100)).notes.find((n) => n.id === c.notes[0].id), false);
    // (A changed name is the one shown; a friendship that's over takes the name away again.)
    const adasFor = async (n) => (await board(n, 100)).notes.find((note) => note.id === adas.id);
    await pal('me', 1, { name: 'Ada L' });
    assert.equal((await adasFor(2)).name, 'Ada L');
    await pal('me', 1, { name: 'Ada' });
    assert.equal((await pal('remove', 2, { code: (await pal('me', 1)).body.code })).status, 200);
    assert.equal('name' in await adasFor(2), false);
    assert.equal((await pal('add', 2, { code: (await pal('me', 1)).body.code })).status, 200);
    assert.equal((await adasFor(2)).name, 'Ada');
  });

  await check('without a friends store, no note has a name', async () => {
    const lone = notes.createNotes({ store: notes.createMemoryStore() });
    const device = 'ab'.repeat(16);
    const left = await lone.leave({ device, mark: 100, tpl: 0, words: WORDS, gift: '' });
    assert.equal(left.status, 200);
    assert.deepEqual(Object.keys(left.body.note).sort(), NOTE_KEYS);
    assert.deepEqual(Object.keys((await lone.board({ device, mark: 100 })).body.notes[0]).sort(), NOTE_KEYS);
    await assert.rejects(() => lone.leave({ device, mark: 200, tpl: 0, words: ['bake', 'badger', 'nope'], gift: '' }), (err) => err instanceof notes.BadNote && err.status === 400 && err.extra.word === 'nope');
  });

  await check('a gift is taken once, and the note says it\'s gone', async () => {
    const { status, body } = await claim(2, adas.id);
    assert.equal(status, 200);
    assert.deepEqual(body, { ok: true, gift: 'hint' });
    const b = await board(2, 100);
    assert.equal(b.claimed, true);
    assert.deepEqual(b.notes.find((n) => n.id === adas.id), { ...adas, mine: false, taken: true, name: 'Ada' });
    const c = await board(3, 100);
    assert.equal(c.claimed, false); // (Bo's doing, not Cy's)
    assert.equal(c.notes.find((n) => n.id === adas.id).taken, true);
    assert.equal((await board(1, 100)).notes[0].taken, true);
    assert.equal((await board(1, 100)).claimed, false);
  });

  await check('the next one after a taken gift is told it\'s gone', async () => {
    const { status, body } = await claim(3, adas.id);
    assert.equal(status, 409);
    assert.equal(body.taken, true);
    assert.equal('claimed' in body, false);
    assert.ok(body.error);
    assert.equal((await board(3, 100)).claimed, false);
  });

  await check('one gift a board each', async () => {
    // Di leaves a Call on the same board. Bo has had a gift here: not another.
    const dis = (await leave(4, 100, { gift: 'call' })).body.note;
    const { status, body } = await claim(2, dis.id);
    assert.equal(status, 409);
    assert.equal(body.claimed, true);
    assert.equal('taken' in body, false);
    assert.equal((await board(4, 100)).notes[0].taken, false);
    // (The same note tapped again: gone, and this board's gift is had.)
    const twice = await claim(2, adas.id);
    assert.equal(twice.status, 409);
    assert.deepEqual([twice.body.taken, twice.body.claimed], [true, true]);
    // Cy, turned down for Ada's, can still have Di's.
    assert.deepEqual((await claim(3, dis.id)).body, { ok: true, gift: 'call' });
    assert.equal((await board(3, 100)).claimed, true);
    // And a gift on one board is nothing to do with the next: Bo takes one on job 300.
    const far = (await leave(4, 300, { gift: 'hint' })).body.note;
    assert.equal((await board(2, 300)).claimed, false);
    assert.deepEqual((await claim(2, far.id)).body, { ok: true, gift: 'hint' });
  });

  await check('your own note, a note with no gift and no note at all can\'t be claimed', async () => {
    const own = await claim(2, bos.id);
    assert.equal(own.status, 400);
    assert.ok(own.body.error);
    assert.equal((await board(2, 100)).notes[0].taken, false);
    const plain = (await board(5, 100)).notes.find((n) => n.gift === '' && !n.mine);
    assert.ok(plain);
    assert.equal((await claim(5, plain.id)).status, 400);
    assert.equal((await board(5, 100)).claimed, false);
    assert.equal((await claim(5, 2 ** 40)).status, 404);
    for (const id of [undefined, null, 0, -1, 1.5, String(adas.id), [adas.id], 2 ** 60]) assert.equal((await claim(5, id)).status, 400, `id ${JSON.stringify(id)}`);
  });

  await check('two taps at once can\'t take two gifts, nor two phones one', async () => {
    const [a, b] = [(await leave(10, 400, { gift: 'hint' })).body.note, (await leave(11, 400, { gift: 'call' })).body.note];
    // One phone, two notes on a board.
    const both = await Promise.all([claim(12, a.id), claim(12, b.id), claim(12, a.id), claim(12, b.id)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409, 409, 409]);
    const after = await board(12, 400);
    assert.equal(after.claimed, true);
    const two = after.notes.filter((n) => n.id === a.id || n.id === b.id);
    assert.deepEqual(two.map((n) => n.taken).sort(), [false, true]);
    // Three phones, the one note that's left.
    const left = two.find((n) => !n.taken);
    const race = await Promise.all([13, 14, 15].map((n) => claim(n, left.id)));
    assert.deepEqual(race.map((r) => r.status).sort(), [200, 409, 409]);
    assert.equal(race.filter((r) => r.body.taken).length, 2);
    // And one phone leaving two notes at once leaves one.
    const n0 = (await board(16, 400)).count;
    const twice = await Promise.all([leave(16, 400), leave(16, 400, { tpl: 3 })]);
    assert.deepEqual(twice.map((r) => r.status).sort(), [200, 409]);
    assert.equal((await board(16, 400)).count, n0 + 1);
  });

  await check('over 18, any plain word goes on a note, and the note is marked mature', async () => {
    const all0 = await had(700, true);
    await had(700); // (and what was there with the switch off, for the next check)
    // Phone 21: three of their own words. Phone 20: clean ones, though over 18. Phone 22: one word that isn't.
    const rude = await leave(21, 700, { words: [' Spank', 'YEET', 'well-oiled '], gift: 'hint', adult: true });
    assert.equal(rude.status, 200);
    assert.deepEqual({ ...rude.body.note, id: 0 }, { id: 0, tpl: 0, words: RUDE, nth: all0 + 1, gift: 'hint', taken: false, mine: true, mature: true });
    const clean = await leave(20, 700, { adult: true });
    assert.equal(clean.status, 200);
    assert.equal(clean.body.note.mature, false);
    assert.equal(clean.body.note.nth, all0 + 2);
    const one = await leave(22, 700, { words: ['bake', 'badger', 'moist'], adult: true });
    assert.equal(one.status, 200);
    assert.equal(one.body.note.mature, true);
    assert.equal(one.body.note.nth, all0 + 3);
  });

  await check('with over 18 off, mature notes aren\'t on the board, your own included', async () => {
    const [n0, all0] = [await had(700), await had(700, true)];
    // Somebody new, over 18: all three, newest first.
    const grown = await board(23, 700, true);
    assert.deepEqual({ ...grown, notes: 0 }, { mark: 700, count: all0 + 3, mine: false, hidden_mine: false, claimed: false, notes: 0 });
    assert.deepEqual(grown.notes.slice(0, 3).map((n) => [n.nth, n.mature, n.words[2]]), [[all0 + 3, true, 'moist'], [all0 + 2, false, 'brave'], [all0 + 1, true, 'well-oiled']]);
    // The same phone with the switch off (or not saying): the clean one, and a count of what it can see.
    for (const adult of [false, undefined]) {
      const young = await board(23, 700, adult);
      assert.deepEqual({ ...young, notes: 0 }, { mark: 700, count: n0 + 1, mine: false, hidden_mine: false, claimed: false, notes: 0 });
      assert.deepEqual(young.notes[0], grown.notes[1]); // (and its place on the board is the same either way)
      assert.ok(young.notes.every((n) => !n.mature));
      assert.equal(JSON.stringify(young).includes('yeet'), false);
    }
    // The writer of a mature one, switch off: they have a note here, and aren't shown it.
    const hid = await board(21, 700, false);
    assert.deepEqual({ ...hid, notes: 0 }, { mark: 700, count: n0 + 1, mine: true, hidden_mine: true, claimed: false, notes: 0 });
    assert.ok(hid.notes.every((n) => !n.mine && !n.mature));
    assert.equal((await leave(21, 700)).status, 409); // (and still can't leave another)
    // Switch on: there it is, on top.
    const shown = await board(21, 700, true);
    assert.deepEqual({ ...shown, notes: 0 }, { mark: 700, count: all0 + 3, mine: true, hidden_mine: false, claimed: false, notes: 0 });
    assert.deepEqual([shown.notes[0].mine, shown.notes[0].mature, shown.notes[0].words], [true, true, RUDE]);
    // The writer of the clean one sees their own either way.
    for (const adult of [false, true]) {
      const b = await board(20, 700, adult);
      assert.deepEqual([b.mine, b.hidden_mine, b.notes[0].mine, b.notes[0].mature], [true, false, true, false]);
    }
    // `claimed` doesn't depend on the switch: a gift taken with it on is still taken with it off.
    assert.deepEqual((await claim(23, shown.notes[0].id)).body, { ok: true, gift: 'hint' });
    assert.equal((await board(23, 700, false)).claimed, true);
    assert.equal((await board(23, 700, true)).claimed, true);
  });

  await check('a board is 60 notes at most: yours, then the newest first', async () => {
    const [n0, all0] = [await had(500), await had(500, true)];
    // 80 notes, every eighth a mature one: 70 clean.
    const ids = [];
    const cleanIds = [];
    for (let i = 0; i < 80; i += 1) {
      const rude = i % 8 === 7;
      const { status, body } = await leave(200 + i, 500, { gift: i % 3 === 0 ? 'hint' : '', adult: rude, words: rude ? RUDE : WORDS });
      assert.equal(status, 200);
      assert.equal(body.note.nth, all0 + i + 1);
      assert.equal(body.note.mature, rude);
      ids.push(body.note.id);
      if (!rude) cleanIds.push(body.note.id);
    }
    assert.deepEqual([...ids].sort((a, b) => a - b), ids); // (ids go up)
    const newest = (list, own) => [...(own ? [own] : []), ...[...list].reverse().filter((id) => id !== own)].slice(0, 60);
    // The third one's writer, over 18: their own on top, then down from the 80th.
    const b = await board(202, 500, true);
    assert.equal(b.count, all0 + 80);
    assert.equal(b.mine, true);
    assert.equal(b.notes.length, 60);
    assert.deepEqual(b.notes.map((n) => n.mine), [true, ...Array(59).fill(false)]);
    assert.deepEqual(b.notes.map((n) => n.id), newest(ids, ids[2]));
    assert.equal(b.notes[0].nth, all0 + 3);
    assert.deepEqual(b.notes.slice(1).map((n) => n.nth), Array.from({ length: 59 }, (_, i) => all0 + 80 - i));
    // The same with the switch off: still 60, all clean, counted out of the 70.
    const c = await board(202, 500, false);
    assert.equal(c.count, n0 + 70);
    assert.deepEqual(c.notes.map((n) => n.id), newest(cleanIds, ids[2]));
    assert.ok(c.notes.every((n) => !n.mature));
    // One of the newest: on top, and not there twice.
    const late = await board(278, 500, true);
    assert.deepEqual(late.notes.map((n) => n.id), newest(ids, ids[78]));
    // Somebody with no note here: the newest 60 of what they may see.
    const out = await board(3, 500, true);
    assert.deepEqual([out.mine, out.hidden_mine, out.count], [false, false, all0 + 80]);
    assert.deepEqual(out.notes.map((n) => n.id), newest(ids));
    assert.ok(out.notes.every((n) => !n.mine && !('name' in n)));
    assert.deepEqual((await board(3, 500)).notes.map((n) => n.id), newest(cleanIds));
    // (And boards keep to themselves.)
    assert.equal((await board(3, 600)).count, await had(600));
  });

  // Phones 30 and 31 write on job 800; 32 to 38 report; 39 looks on.
  let reported;
  let other;
  await check('a reported note is gone for whoever reported it, at once', async () => {
    reported = (await leave(30, 800, { gift: 'hint' })).body.note;
    other = (await leave(31, 800)).body.note;
    const n0 = (await board(39, 800)).count;
    const on = async (n) => (await board(n, 800)).notes.some((note) => note.id === reported.id);
    assert.equal(await on(32), true);
    assert.deepEqual(await report(32, reported.id), { status: 200, body: { ok: true } });
    const mine = await board(32, 800);
    assert.equal(mine.count, n0 - 1);
    assert.equal(mine.notes.some((n) => n.id === reported.id), false);
    assert.equal(mine.notes.some((n) => n.id === other.id), true);
    assert.equal((await board(32, 800, true)).notes.some((n) => n.id === reported.id), false); // (over 18 or not)
    // Everybody else still has it.
    assert.equal(await on(39), true);
    assert.equal((await board(39, 800)).count, n0);
    assert.equal(await on(30), true);
  });

  await check('your own note, and no note at all, can\'t be reported', async () => {
    const own = await report(30, reported.id);
    assert.equal(own.status, 400);
    assert.ok(own.body.error);
    assert.equal((await report(32, 2 ** 40)).status, 404);
    for (const id of [undefined, null, 0, -1, 1.5, String(reported.id), [reported.id]]) assert.equal((await report(32, id)).status, 400, `id ${JSON.stringify(id)}`);
    assert.equal((await send(`${base}/notes/report`, { id: reported.id })).status, 400);
  });

  await check('three players\' reports take a note off the board for everyone but its writer', async () => {
    const n0 = (await board(39, 800)).count;
    const on = async (n) => (await board(n, 800)).notes.some((note) => note.id === reported.id);
    // The same phone again, as often as it likes, is still one.
    for (let i = 0; i < 5; i += 1) assert.deepEqual(await report(32, reported.id), { status: 200, body: { ok: true } });
    assert.equal(await on(39), true);
    assert.equal((await report(33, reported.id)).status, 200);
    assert.equal(await on(39), true); // (two)
    assert.equal((await report(34, reported.id)).status, 200);
    assert.equal(await on(39), false); // (three)
    assert.equal((await board(39, 800)).count, n0 - 1);
    assert.equal((await board(39, 800, true)).notes.some((n) => n.id === reported.id), false);
    assert.equal((await board(39, 800)).notes.some((n) => n.id === other.id), true);
    // Its writer isn't told: it's still there for them, as theirs.
    const theirs = await board(30, 800);
    assert.deepEqual([theirs.mine, theirs.hidden_mine, theirs.notes[0].id, theirs.notes[0].mine], [true, false, reported.id, true]);
    assert.equal((await leave(30, 800)).status, 409);
  });

  await check('Steven\'s routes want the admin key', async () => {
    for (const key of [null, '', 'wrong', `${KEY}x`, KEY.slice(1)]) {
      assert.equal((await adminList('?mark=800', key)).status, 401);
      assert.equal((await adminDo('remove', { id: other.id }, key)).status, 401);
      assert.equal((await adminDo('clear', { id: reported.id }, key)).status, 401);
    }
    // (Nothing was removed or cleared.)
    assert.equal((await board(39, 800)).notes.some((n) => n.id === other.id), true);
    assert.equal((await board(39, 800)).notes.some((n) => n.id === reported.id), false);
    // And a server with no key set has nobody to let in.
    const keyless = createApp({ isProduction: false, ...roomy });
    const srv = keyless.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${srv.address().port}/notes/admin`, { headers: { 'x-admin-key': '' } });
      assert.equal(res.status, 503);
    } finally {
      srv.close();
    }
  });

  await check('Steven sees every note on a board, with its reports and no device', async () => {
    const { status, body } = await adminList('?mark=800');
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body), ['notes']);
    for (const n of body.notes) assert.deepEqual(Object.keys(n).sort(), ADMIN_KEYS);
    assert.ok(body.notes.every((n) => n.mark === 800));
    assert.deepEqual(body.notes.map((n) => n.id), body.notes.map((n) => n.id).sort((a, b) => b - a)); // (newest first)
    const a = body.notes.find((n) => n.id === reported.id);
    assert.deepEqual({ ...a, nth: 0, createdAt: 0 }, { id: reported.id, mark: 800, tpl: 0, words: WORDS, nth: 0, gift: 'hint', taken: false, mature: false, reports: 3, hidden: true, createdAt: 0 });
    assert.equal(a.nth, reported.nth);
    assert.ok(a.createdAt > START && a.createdAt <= clock);
    const b = body.notes.find((n) => n.id === other.id);
    assert.deepEqual([b.reports, b.hidden], [0, false]);
    // A mature one says so, and a taken gift shows.
    const rude = (await adminList('?mark=700')).body.notes.find((n) => n.nth === (before['700|true'] || 0) + 1);
    assert.deepEqual([rude.words, rude.mature, rude.taken, rude.gift], [RUDE, true, true, 'hint']);
    // With no mark, every board's.
    const every = (await adminList()).body.notes;
    assert.ok(new Set(every.map((n) => n.mark)).size >= 5);
    assert.ok(every.some((n) => n.id === reported.id) && every.some((n) => n.id === adas.id));
    assert.equal(every.find((n) => n.id === adas.id).nth, adas.nth); // (a place on its own board, not among them all)
    for (const mark of ['abc', '150', '0', '100.5', '-100', '99999999']) assert.equal((await adminList(`?mark=${mark}`)).status, 400, mark);
  });

  await check('a cleared note is back on the board, and the same reports don\'t take it off again', async () => {
    const on = async (n) => (await board(n, 800)).notes.some((note) => note.id === reported.id);
    assert.deepEqual(await adminDo('clear', { id: reported.id }), { status: 200, body: { ok: true } });
    assert.equal(await on(39), true);
    const listed = (await adminList('?mark=800')).body.notes.find((n) => n.id === reported.id);
    assert.deepEqual([listed.reports, listed.hidden], [0, false]);
    // Those who reported it still don't want to see it, and saying so again counts for nothing.
    for (const n of [32, 33, 34]) {
      assert.equal(await on(n), false);
      assert.equal((await report(n, reported.id)).status, 200);
    }
    assert.equal(await on(39), true);
    // Three more players do take it off again.
    for (const n of [35, 36]) assert.equal((await report(n, reported.id)).status, 200);
    assert.equal(await on(39), true);
    assert.equal((await report(37, reported.id)).status, 200);
    assert.equal(await on(39), false);
    assert.equal((await adminList('?mark=800')).body.notes.find((n) => n.id === reported.id).reports, 3);
    assert.equal((await adminDo('clear', { id: 2 ** 40 })).status, 404);
    for (const body of [{}, { id: 0 }, { id: String(reported.id) }, [reported.id]]) assert.equal((await adminDo('clear', body)).status, 400);
  });

  await check('a removed note is gone for good', async () => {
    const n0 = (await board(39, 800)).count;
    assert.equal((await report(38, other.id)).status, 200); // (its report goes with it)
    assert.deepEqual(await adminDo('remove', { id: other.id }), { status: 200, body: { ok: true } });
    assert.equal((await board(39, 800)).count, n0 - 1);
    for (const n of [39, 31, 38]) assert.equal((await board(n, 800, true)).notes.some((note) => note.id === other.id), false);
    assert.equal((await adminList('?mark=800')).body.notes.some((n) => n.id === other.id), false);
    assert.equal((await adminDo('remove', { id: other.id })).status, 404);
    assert.equal((await claim(39, other.id)).status, 404);
    assert.equal((await report(39, other.id)).status, 404);
    for (const body of [{}, { id: 0 }, { id: String(reported.id) }, [reported.id]]) assert.equal((await adminDo('remove', body)).status, 400);
    // Its writer has no note there now, and the others on the board are untouched.
    const theirs = await board(31, 800);
    assert.deepEqual([theirs.mine, theirs.hidden_mine], [false, false]);
    assert.equal((await adminList('?mark=800')).body.notes.some((n) => n.id === reported.id), true);
    // A note with reports and a taken gift goes without complaint.
    const gone = (await leave(40, 900, { gift: 'call' })).body.note;
    assert.equal((await claim(41, gone.id)).status, 200);
    for (const n of [41, 42, 43]) assert.equal((await report(n, gone.id)).status, 200);
    assert.equal((await adminDo('remove', { id: gone.id })).status, 200);
    assert.equal((await board(40, 900)).mine, false);
  });

  await check('each phone gets so many asks an hour', async () => {
    const tight = createApp({ isProduction: false, ...roomy, friendsPerDeviceHour: 3, notesPerDeviceHour: 3 });
    const srv = tight.listen(0);
    const url = `http://127.0.0.1:${srv.address().port}/notes`;
    try {
      for (let i = 0; i < 3; i += 1) assert.equal((await send(`${url}/board`, { device: dev(500), mark: 100 })).status, 200);
      const over = await fetch(`${url}/board`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device: dev(500), mark: 100 }) });
      assert.equal(over.status, 429);
      assert.ok(Number(over.headers.get('retry-after')) > 0);
      assert.equal((await send(`${url}/board`, { device: dev(501), mark: 100 })).status, 200); // (another phone is its own)
      // Leaving, taking and reporting are counted together, apart from reading.
      const left = await send(`${url}/leave`, { device: dev(501), mark: 100, tpl: 0, words: WORDS, gift: 'hint' });
      assert.equal(left.status, 200);
      assert.equal((await send(`${url}/leave`, { device: dev(500), mark: 100, tpl: 0, words: WORDS, gift: '' })).status, 200);
      assert.equal((await send(`${url}/claim`, { device: dev(500), id: left.body.note.id })).status, 200);
      assert.equal((await send(`${url}/report`, { device: dev(500), id: left.body.note.id })).status, 200);
      for (const [route, body] of [['report', { id: left.body.note.id }], ['claim', { id: left.body.note.id }], ['leave', { mark: 200, tpl: 0, words: WORDS, gift: '' }]]) {
        assert.equal((await send(`${url}/${route}`, { device: dev(500), ...body })).status, 429, route);
      }
    } finally {
      srv.close();
    }
  });

  await check('with nowhere to keep them, notes are off', async () => {
    const off = createApp({ isProduction: true, adminKey: KEY });
    const srv = off.listen(0);
    const url = `http://127.0.0.1:${srv.address().port}/notes`;
    const https = { 'Content-Type': 'application/json', 'x-forwarded-proto': 'https' };
    try {
      for (const route of ['board', 'leave', 'claim', 'report']) {
        const res = await fetch(`${url}/${route}`, { method: 'POST', headers: https, body: JSON.stringify({ device: dev(1), mark: 100 }) });
        assert.equal(res.status, 503, route);
        assert.ok((await res.json()).error);
      }
      assert.equal((await fetch(`${url}/admin`, { headers: { ...https, 'x-admin-key': KEY } })).status, 503);
      assert.equal((await fetch(`${url}/admin/remove`, { method: 'POST', headers: { ...https, 'x-admin-key': KEY }, body: '{"id":1}' })).status, 503);
    } finally {
      srv.close();
    }
    assert.equal((await (await fetch(`${base}/health`)).json()).notes, true);
  });

  await check('no response anywhere has a device id in it', async () => {
    assert.ok(said.length > 400 && devices.length > 100);
    for (const d of devices) {
      for (const piece of [d, d.slice(0, 8), d.slice(-8)]) {
        const where = said.find((s) => s.toLowerCase().includes(piece));
        assert.equal(where, undefined, `a device id came back in ${String(where).slice(0, 60)}...`);
      }
    }
    assert.ok(said.join('\n').includes('"badger"') && said.some((s) => s.includes('"createdAt"'))); // (it did look at something)
  });

  server.close();
  console.log(failed ? `${failed} FAILED` : 'notes: all ok');
  process.exit(failed ? 1 : 0);
}

main();
