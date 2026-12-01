// Mounts TubeTime the same way music-grid's server.js does, for local runs and tests:
//   DATABASE_URL=postgres://localhost/tubetime node tubetime/test/serve.js
const express = require('express');
const config = require('../lib/config');
const app = express();
app.use(config.BASE || '/', require('..'));
app.listen(process.env.PORT || 3000, () => console.log(`TubeTime on ${config.APP_URL}/`));
