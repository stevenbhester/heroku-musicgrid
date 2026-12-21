// Last Mile's routes: POST /feedback (bug reports and feedback sent from inside
// the game, each filed as an issue in a GitHub repo), POST and GET /ratings
// (testers' level ratings, kept in the database: see ratings.js), POST /daily and
// GET /daily/stats (daily puzzle results and today's numbers: see daily.js), POST /friends/... (friend codes,
// the friends' board, recordings, reactions and the bell: see friends.js), POST /notes/... (the sticky notes
// players leave each other every 100 jobs, and reporting one; and for Steven, GET /notes/admin and
// POST /notes/admin/remove and /clear: see notes.js) and GET /health. Built on
// Frontiers Celestia's report pipeline (frontiers/): the same GitHub client,
// filing, de-duplication and rate limits, with Last Mile's own fields and issue.

const express = require('express');
const { createGitHub } = require('../frontiers/github');
const { createLimiter } = require('../frontiers/ratelimit');
const { createReporter, DailyCapReached } = require('../frontiers/reports');
const { validateFeedback } = require('./validate');
const issue = require('./issue');
const crypto = require('crypto');
const { createRatings, createMemoryStore, createPgStore, BadRating } = require('./ratings');
const daily = require('./daily');
const skill = require('./skill');
const friends = require('./friends');
const notes = require('./notes');

// A screenshot of 1 MB is about 1.4 MB as base64, and the log fits in the rest.
const BODY_LIMIT = '2mb';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function createApp(cfg) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    if (cfg.isProduction && req.get('x-forwarded-proto') === 'http') return res.status(403).json({ error: 'Use https.' });
    next();
  });

  const filing = Boolean(cfg.githubToken && cfg.githubRepo);
  const limiter = createLimiter();
  const reporter = filing ? createReporter({
    github: createGitHub({ token: cfg.githubToken, repo: cfg.githubRepo, branch: cfg.githubBranch, api: cfg.githubApi, agent: 'last-mile-feedback' }),
    allow: () => limiter.hit('everyone', 'today', cfg.perDay, DAY).allowed,
    dedupeMs: cfg.dedupeHours * HOUR,
    format: issue,
    labels: (report) => [report.kind, 'from-game'],
  }) : null;

  // Level ratings keep to Postgres when there's a database. Without one they're
  // held in memory, which a restart wipes, so production turns them off instead.
  const ratingsStore = cfg.ratingsStore
    || (cfg.databaseUrl ? createPgStore({ url: cfg.databaseUrl }) : null)
    || (cfg.isProduction ? null : createMemoryStore());
  const ratings = ratingsStore ? createRatings({ store: ratingsStore }) : null;
  const ratingsRoute = (job) => async (req, res) => {
    if (!ratings) return res.status(503).json({ error: 'Ratings aren\'t being taken right now.' });
    try {
      const out = await job(req);
      res.status(out.status).json(out.body);
    } catch (err) {
      if (err instanceof BadRating) return res.status(400).json({ error: err.message });
      console.error(`[lm ratings] ${err.message}`);
      res.status(502).json({ error: 'Couldn\'t save that just now. Try again later.' });
    }
  };

  // Daily results: the same database, or memory off production.
  const dailyStore = cfg.dailyStore
    || (cfg.databaseUrl ? daily.createPgStore({ url: cfg.databaseUrl }) : null)
    || (cfg.isProduction ? null : daily.createMemoryStore());
  const days = dailyStore ? daily.createDaily({ store: dailyStore, now: cfg.now }) : null;
  const dailyRoute = (job) => async (req, res) => {
    if (!days) return res.status(503).json({ error: 'Daily results aren\'t being taken right now.' });
    try {
      const out = await job(req);
      res.status(out.status).json(out.body);
    } catch (err) {
      if (err instanceof daily.BadResult) return res.status(400).json({ error: err.message });
      console.error(`[lm daily] ${err.message}`);
      res.status(502).json({ error: 'Couldn\'t do that just now. Try again later.' });
    }
  };

  // Friends: its own tables beside the daily results, which it reads (through the same few connections when
  // that's Postgres). Off wherever the daily results are.
  const friendsStore = cfg.friendsStore
    || (dailyStore && dailyStore.pool ? friends.createPgStore({ pool: dailyStore.pool }) : null)
    || (cfg.isProduction ? null : friends.createMemoryStore());
  const pals = dailyStore && friendsStore ? friends.createFriends({ store: friendsStore, dailyStore, now: cfg.now }) : null;
  // Every one is a POST with the phone's id in the body, and counted against that id: `family` is which count,
  // `max` how many an hour. An id costs nothing to make up, though, so they're counted by address as well.
  const friendsPerIp = limiter.limit({ name: 'friends-hour', max: cfg.friendsPerIpHour || 1200, windowMs: HOUR, error: 'Too many requests. Try again later.' });
  const friendsRoute = (path, family, max, job, limit = '8kb') => app.post(
    `/friends/${path}`,
    friendsPerIp,
    express.json({ limit, strict: true }),
    async (req, res) => {
      if (!pals) return res.status(503).json({ error: 'Friends aren\'t switched on right now.' });
      try {
        const went = limiter.hit(`friends-${family}`, friends.deviceOf(req.body), max, HOUR);
        if (!went.allowed) {
          res.setHeader('Retry-After', String(went.retryAfter));
          return res.status(429).json({ error: 'Too many requests. Try again later.' });
        }
        const out = await job(req.body);
        res.status(out.status).json(out.body);
      } catch (err) {
        if (err instanceof friends.BadFriend) return res.status(err.status).json({ error: err.message, ...err.extra });
        console.error(`[lm friends] ${err.message}`);
        res.status(502).json({ error: 'Couldn\'t do that just now. Try again later.' });
      }
    },
  );
  const perDevice = cfg.friendsPerDeviceHour || 120;
  friendsRoute('me', 'me', perDevice, (body) => pals.me(body));
  friendsRoute('add', 'edit', perDevice, (body) => pals.add(body));
  friendsRoute('remove', 'edit', perDevice, (body) => pals.remove(body));
  friendsRoute('notify', 'edit', perDevice, (body) => pals.notify(body));
  friendsRoute('board', 'board', perDevice, (body) => pals.board(body));
  friendsRoute('run', 'run', perDevice, (body) => pals.run(body));
  // (A recording is up to 64 KB of JSON, and there's one a day to send.)
  friendsRoute('run/save', 'save', cfg.runSavesPerDeviceHour || 30, (body) => pals.save(body), '96kb');
  friendsRoute('react', 'react', perDevice, (body) => pals.react(body));
  friendsRoute('bell', 'bell', perDevice, (body) => pals.bell(body));

  // Milestone notes: a table of their own in the same database, through the same few connections. A note's
  // writer is named to their friends, so the friends' store is read for that (and without one, nobody is).
  const notesStore = cfg.notesStore
    || (dailyStore && dailyStore.pool ? notes.createPgStore({ pool: dailyStore.pool }) : null)
    || (cfg.isProduction ? null : notes.createMemoryStore());
  const stickies = notesStore ? notes.createNotes({ store: notesStore, friendsStore, now: cfg.now }) : null;
  // Counted the way the friends' routes are: by address across all of them, and by phone for each `family`.
  const notesPerIp = limiter.limit({ name: 'notes-hour', max: cfg.friendsPerIpHour || 1200, windowMs: HOUR, error: 'Too many requests. Try again later.' });
  const notesRoute = (path, family, max, job) => app.post(
    `/notes/${path}`,
    notesPerIp,
    express.json({ limit: '8kb', strict: true }),
    async (req, res) => {
      if (!stickies) return res.status(503).json({ error: 'Notes aren\'t switched on right now.' });
      try {
        const went = limiter.hit(`notes-${family}`, notes.deviceOf(req.body), max, HOUR);
        if (!went.allowed) {
          res.setHeader('Retry-After', String(went.retryAfter));
          return res.status(429).json({ error: 'Too many requests. Try again later.' });
        }
        const out = await job(req.body);
        res.status(out.status).json(out.body);
      } catch (err) {
        if (err instanceof notes.BadNote) return res.status(err.status).json({ error: err.message, ...err.extra });
        console.error(`[lm notes] ${err.message}`);
        res.status(502).json({ error: 'Couldn\'t do that just now. Try again later.' });
      }
    },
  );
  notesRoute('board', 'board', perDevice, (body) => stickies.board(body));
  // (There's one note to leave and one gift to take every 100 jobs: 60 an hour is far more than any game needs.
  // Reports come out of the same 60.)
  const notesWrites = cfg.notesPerDeviceHour || 60;
  notesRoute('leave', 'write', notesWrites, (body) => stickies.leave(body));
  notesRoute('claim', 'write', notesWrites, (body) => stickies.claim(body));
  notesRoute('report', 'write', notesWrites, (body) => stickies.report(body));

  app.get('/health', (req, res) => res.json({ ok: true, filing, ratings: Boolean(ratings), daily: Boolean(days), friends: Boolean(pals), notes: Boolean(stickies) }));

  app.post(
    '/daily',
    limiter.limit({ name: 'daily-hour', max: cfg.dailyPerIpHour || 120, windowMs: HOUR, error: 'Too many results. Try again later.' }),
    express.json({ limit: '8kb', strict: true }),
    dailyRoute((req) => days.add(req.body)),
  );
  app.get(
    '/daily/stats',
    limiter.limit({ name: 'daily-stats-hour', max: cfg.dailyStatsPerIpHour || 600, windowMs: HOUR, error: 'Too many requests. Try again later.' }),
    dailyRoute((req) => days.stats(req.query)),
  );

  app.post(
    '/ratings',
    limiter.limit({ name: 'rate-hour', max: cfg.ratingsPerIpHour, windowMs: HOUR, error: 'Too many ratings. Try again later.' }),
    express.json({ limit: '32kb', strict: true }),
    ratingsRoute((req) => ratings.add(req.body)),
  );
  // Reading them back is for Steven only: the same key as MusicGrid's admin page. Besides tools/ratings.py,
  // stevenhester.com/last-mile/stats/ reads them from the browser, so that site (and only that site) may
  // ask; it still has to send the key. Wrong keys are capped per address so the key can't be guessed.
  const READERS = new Set(['https://www.stevenhester.com', 'https://stevenhester.com', ...(cfg.ratingsReaders || [])]);
  const readerCors = (req, res, next) => {
    const origin = req.get('origin');
    if (origin && READERS.has(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Vary', 'Origin');
      res.set('Access-Control-Allow-Methods', 'GET');
      res.set('Access-Control-Allow-Headers', 'x-admin-key');
      res.set('Access-Control-Max-Age', '600');
    }
    next();
  };
  app.options('/ratings', readerCors, (req, res) => res.sendStatus(204));
  app.options('/testers', readerCors, (req, res) => res.sendStatus(204));
  const keyTries = limiter.limit({ name: 'ratings-read-hour', max: cfg.ratingsReadsPerIpHour || 120, windowMs: HOUR, error: 'Too many tries. Try again later.' });
  const adminOnly = (req, res, next) => {
    if (!cfg.adminKey) return res.status(503).json({ error: 'Set ADMIN_KEY in the Heroku config vars to read ratings.' });
    const sent = Buffer.from(String(req.get('x-admin-key') || ''));
    const want = Buffer.from(cfg.adminKey);
    if (sent.length !== want.length || !crypto.timingSafeEqual(sent, want)) return res.status(401).json({ error: 'Admin key required.' });
    next();
  };
  app.get('/ratings', readerCors, keyTries, adminOnly, ratingsRoute((req) => ratings.list(req.query)));

  // Looking after the notes boards is Steven's too, with the same key: every note on a board with how many
  // have reported it, taking one off for good, and putting a reported one back (notes.js).
  const notesAdmin = (job) => async (req, res) => {
    if (!stickies) return res.status(503).json({ error: 'Notes aren\'t switched on right now.' });
    try {
      const out = await job(req);
      res.status(out.status).json(out.body);
    } catch (err) {
      if (err instanceof notes.BadNote) return res.status(err.status).json({ error: err.message, ...err.extra });
      console.error(`[lm notes] ${err.message}`);
      res.status(502).json({ error: 'Couldn\'t do that just now. Try again later.' });
    }
  };
  app.get('/notes/admin', keyTries, adminOnly, notesAdmin((req) => stickies.adminList(req.query)));
  // (The key is asked for before the body is read.)
  app.post('/notes/admin/remove', keyTries, adminOnly, express.json({ limit: '2kb', strict: true }), notesAdmin((req) => stickies.adminRemove(req.body)));
  app.post('/notes/admin/clear', keyTries, adminOnly, express.json({ limit: '2kb', strict: true }), notesAdmin((req) => stickies.adminClear(req.body)));

  // What the records say about each tester (lastmile/skill.js): an estimated skill, and where they stand for
  // skill and grit. Everyone's, for Steven's stats page (the same key); and a phone's own, for the game's
  // "Show my data", asked for by the random id only that phone has. Worked out from all the records, so it's
  // kept for a minute between askers.
  let recordsAt = 0;
  let records = [];
  const allRecords = async () => {
    if (Date.now() - recordsAt > 60_000) {
      await ratingsStore.ready();
      records = await ratingsStore.list('', 20000);
      recordsAt = Date.now();
    }
    return records;
  };
  // (With each phone's daily streak, { device: {...} }, from the daily results: daily.js, streaks.)
  const dailyStreaks = async () => {
    try {
      // (Phones by the first 8 characters of their id, as the page shows them and skill.everyone names them.)
      return days ? Object.fromEntries(Object.entries(await days.everyone()).map(([device, v]) => [device.slice(0, 8), v])) : {};
    } catch (err) {
      console.error(`[lm daily] streaks: ${err.message}`);
      return {};
    }
  };
  app.get('/testers', readerCors, keyTries, adminOnly, ratingsRoute(async () => ({ status: 200, body: { testers: skill.everyone(await allRecords()), bots: skill.BOTS, botJobs: skill.BOT_JOBS, daily: await dailyStreaks() } })));
  app.post(
    '/me',
    limiter.limit({ name: 'me-hour', max: cfg.mePerIpHour || 60, windowMs: HOUR, error: 'Too many requests. Try again later.' }),
    express.json({ limit: '2kb', strict: true }),
    ratingsRoute(async (req) => {
      const device = req.body && req.body.device;
      if (typeof device !== 'string' || !/^[0-9a-f]{32}$/.test(device)) throw new BadRating('device must be 32 hex characters.');
      return { status: 200, body: skill.mine(await allRecords(), device) };
    }),
  );

  app.post(
    '/feedback',
    limiter.limit({ name: 'hour', max: cfg.perIpHour, windowMs: HOUR }),
    limiter.limit({ name: 'day', max: cfg.perIpDay, windowMs: DAY }),
    express.json({ limit: BODY_LIMIT, strict: true }),
    async (req, res) => {
      if (!reporter) return res.status(503).json({ error: 'Feedback isn\'t being taken right now.' });
      const result = validateFeedback(req.body);
      if (!result.ok) return res.status(400).json({ error: result.error });
      try {
        const { id, duplicate } = await reporter.file(result.report);
        res.status(duplicate ? 200 : 201).json({ ok: true, id, duplicate });
      } catch (err) {
        if (err instanceof DailyCapReached) {
          res.setHeader('Retry-After', '3600');
          return res.status(429).json({ error: 'Too many reports today. Try again later.' });
        }
        console.error(`[lm feedback] Not filed: ${err.message}`);
        res.status(502).json({ error: 'Couldn\'t send that just now. Try again later.' });
      }
    },
  );

  app.use((req, res) => res.status(404).json({ error: 'Nothing here.' }));
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'That report is too big.' });
    if (err.status >= 400 && err.status < 500) return res.status(400).json({ error: 'That isn\'t valid JSON.' });
    console.error(`[lm feedback] ${err.message}`);
    res.status(500).json({ error: 'Something went wrong.' });
  });
  return app;
}

module.exports = { createApp };
