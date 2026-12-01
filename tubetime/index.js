// TubeTime: NG tube log with accounts, mounted by music-grid's server.js at /tubetime.
// It's a separate Express app (not just a router) so its proxy trust, security headers and
// error handling stay inside /tubetime and never touch the rest of music-grid.
const path = require('path');
const fs = require('fs');
const express = require('express');
const config = require('./lib/config');
const db = require('./lib/db');
const S = require('./lib/security');
const auth = require('./lib/auth');

const app = express();
app.set('trust proxy', 1); // Heroku's router; makes req.ip (rate limits) and req.secure correct
app.disable('x-powered-by');
app.use(S.securityHeaders);

// Force HTTPS.
app.use((req, res, next) => (config.secure && !req.secure && req.method === 'GET'
  ? res.redirect(301, config.APP_ORIGIN + req.originalUrl) : next()));

// Tables are created on first use; until the database answers, say so instead of crashing.
app.use((req, res, next) => db.migrate().then(() => next(), e => {
  console.error('[tubetime] database setup failed:', e.message);
  res.status(503).json({ error: 'Starting up, try again in a moment' });
}));

app.use(auth.loadUser);
app.use('/auth', auth.router);
app.use('/api', require('./lib/api'));
app.use(['/auth', '/api'], (req, res) => res.status(404).json({ error: 'Not found' }));

// Pages: name and mount path are filled in at startup.
const B = config.BASE;
const PUBLIC = path.join(__dirname, 'public');
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// "TubeTime" -> "Tube<b>Time</b>": the second half of the name gets the accent color.
const split = config.APP_NAME.match(/^(.+?)([A-Z][^A-Z]*)$/) || config.APP_NAME.match(/^(.+?)(\s.+)$/);
const BRAND = split ? `${esc(split[1])}<b>${esc(split[2])}</b>` : esc(config.APP_NAME);
const PAGES = { '/': 'index', '/stats': 'stats', '/login': 'login', '/verify': 'verify', '/reset': 'reset', '/join': 'join', '/settings': 'settings', '/privacy': 'privacy' };
const html = {};
for (const name of new Set(Object.values(PAGES))) {
  html[name] = fs.readFileSync(path.join(PUBLIC, 'pages', `${name}.html`), 'utf8')
    .replaceAll('{{APP_NAME}}', esc(config.APP_NAME)).replaceAll('{{BRAND}}', BRAND).replaceAll('{{BASE}}', esc(B));
}
const signedInOnly = new Set(['index', 'stats', 'settings']);
const localPath = p => typeof p === 'string' && /^\/(?![/\\])/.test(p);
for (const [route, name] of Object.entries(PAGES)) {
  app.get(route, (req, res) => {
    // /tubetime (no slash) -> /tubetime/ so relative URLs behave.
    if (route === '/' && req.originalUrl.split('?')[0] === B && B) return res.redirect(301, B + '/');
    if (signedInOnly.has(name) && !req.user) return res.redirect(B + '/login' + (route === '/' ? '' : '?next=' + encodeURIComponent(B + route)));
    if (name === 'login' && req.user) return res.redirect(localPath(req.query.next) ? req.query.next : B + '/');
    res.set('Cache-Control', 'no-store').type('html').send(html[name]);
  });
}
app.get('/manifest.webmanifest', (req, res) => res.type('application/manifest+json').json({
  name: config.APP_NAME, short_name: config.APP_NAME, start_url: B + '/', scope: B + '/', display: 'standalone',
  background_color: '#fff7f0', theme_color: '#fff7f0', icons: [{ src: B + '/icon.svg', sizes: 'any', type: 'image/svg+xml' }],
}));
app.use(express.static(PUBLIC, { index: false, maxAge: config.secure ? '1h' : 0 }));
app.use((req, res) => res.status(404).type('text').send('Not found'));

app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Bad JSON' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Too big' });
  console.error('[tubetime]', req.method, req.path, err.message);
  res.status(500).json({ error: 'Something went wrong on our end' });
});

setInterval(() => db.sweep().catch(e => console.error('[tubetime] sweep:', e.message)), 3600e3).unref();

module.exports = app;
