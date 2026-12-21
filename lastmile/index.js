// Last Mile's routes, mounted at /lm by server.js before its body parser (a
// report with a screenshot is bigger than the default 100 KB). Settings are
// prefixed LM_ so they never clash with MusicGrid's or Frontiers Celestia's:
//   LM_GITHUB_TOKEN   a fine-grained token for the feedback repo only
//                     (Contents: read and write, Issues: read and write)
//   LM_GITHUB_REPO    default stevenbhester/last-mile-feedback
//   LM_GITHUB_BRANCH  default main
//   LM_REPORTS_PER_IP_HOUR / _PER_IP_DAY / _PER_DAY, LM_DEDUPE_HOURS
//   LM_RATINGS_PER_IP_HOUR   default 600
//   LM_DAILY_PER_IP_HOUR     default 120 (daily results sent), LM_DAILY_STATS_PER_IP_HOUR default 600
//   LM_FRIENDS_PER_IP_HOUR   default 1200 (every /friends route together, by address; each phone also gets
//                            LM_FRIENDS_PER_DEVICE_HOUR, default 120, per kind of route, and
//                            LM_RUN_SAVES_PER_DEVICE_HOUR, default 30, for sending recordings)
//   LM_NOTES_PER_DEVICE_HOUR default 60 (notes left, gifts taken and notes reported, per phone; /notes routes
//                            are counted by address and for reading a board the way /friends ones are, with
//                            the same numbers)
// Without a token, POST /feedback answers 503 and nothing is filed.
// Level ratings (/ratings) use the app's own DATABASE_URL, and reading them
// back needs the app's ADMIN_KEY. Daily results (/daily) use the same database;
// today's numbers (/daily/stats) are open to anyone (they're totals, no one's own). Friends (/friends/...)
// keep their tables there too, and so do the milestone notes (/notes/board, /notes/leave, /notes/claim,
// /notes/report). Looking after the notes (GET /notes/admin, POST /notes/admin/remove and /notes/admin/clear)
// needs ADMIN_KEY as well. The words a board takes are in note_words.json (the game's own list, copied here)
// and note_blocked.json (the ones it takes from nobody: this server's alone, and Steven's to edit).

const { createApp } = require('./app');

const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
const isProduction = (process.env.NODE_ENV || '').toLowerCase() === 'production';

const cfg = {
  isProduction,
  githubToken: (process.env.LM_GITHUB_TOKEN || '').trim(),
  githubRepo: (process.env.LM_GITHUB_REPO || 'stevenbhester/last-mile-feedback').trim(),
  githubBranch: (process.env.LM_GITHUB_BRANCH || 'main').trim(),
  // A test hook (a fake GitHub). Refused in production: whatever it names gets the token.
  githubApi: (process.env.LM_GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, ''),
  perIpHour: num(process.env.LM_REPORTS_PER_IP_HOUR, 10),
  perIpDay: num(process.env.LM_REPORTS_PER_IP_DAY, 30),
  perDay: num(process.env.LM_REPORTS_PER_DAY, 300),
  dedupeHours: num(process.env.LM_DEDUPE_HOURS, 24),
  ratingsPerIpHour: num(process.env.LM_RATINGS_PER_IP_HOUR, 600),
  dailyPerIpHour: num(process.env.LM_DAILY_PER_IP_HOUR, 120),
  dailyStatsPerIpHour: num(process.env.LM_DAILY_STATS_PER_IP_HOUR, 600),
  friendsPerIpHour: num(process.env.LM_FRIENDS_PER_IP_HOUR, 1200),
  friendsPerDeviceHour: num(process.env.LM_FRIENDS_PER_DEVICE_HOUR, 120),
  runSavesPerDeviceHour: num(process.env.LM_RUN_SAVES_PER_DEVICE_HOUR, 30),
  notesPerDeviceHour: num(process.env.LM_NOTES_PER_DEVICE_HOUR, 60),
  databaseUrl: (process.env.DATABASE_URL || '').trim(),
  adminKey: process.env.ADMIN_KEY || '',
};

if (cfg.isProduction && process.env.LM_GITHUB_API_URL) {
  console.error('[lm] LM_GITHUB_API_URL is a test hook; ignoring reports until it is unset.');
  cfg.githubToken = '';
}

module.exports = createApp(cfg);
