// Wrong Legs inside the MusicGrid server (copied there as wronglegs/index.js by tools/publish.sh).
// server.js there does: app.use('/wl', require('./wronglegs').router);  before express.json().
const game = require('./game.js');
game.setBase(() => process.env.WL_PAGES || 'https://stevenhester.com/wronglegs');
module.exports = { router: (req, res, next) => { if (!game.handle(req, res)) next(); } };
