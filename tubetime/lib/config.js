// TubeTime settings, from TUBETIME_* config vars (it shares the music-grid Heroku app, so
// everything is prefixed). See tubetime/.env.example.
const env = process.env;

// Full public URL including the mount path, e.g. https://music-grid-io-42616e204fd3.herokuapp.com/tubetime
const APP_URL = (env.TUBETIME_URL || `http://localhost:${env.PORT || 3000}/tubetime`).replace(/\/+$/, '');
const url = new URL(APP_URL);
const secure = url.protocol === 'https:';

module.exports = {
  APP_NAME: env.TUBETIME_NAME || 'TubeTime',
  APP_URL,
  APP_ORIGIN: url.origin,
  BASE: url.pathname.replace(/\/+$/, ''), // '/tubetime'
  secure, // true on Heroku; also used as "this is production"
  DATABASE_URL: env.DATABASE_URL,
  google: env.TUBETIME_GOOGLE_CLIENT_ID && env.TUBETIME_GOOGLE_CLIENT_SECRET
    ? { id: env.TUBETIME_GOOGLE_CLIENT_ID, secret: env.TUBETIME_GOOGLE_CLIENT_SECRET } : null,
  facebook: env.TUBETIME_FACEBOOK_APP_ID && env.TUBETIME_FACEBOOK_APP_SECRET
    ? { id: env.TUBETIME_FACEBOOK_APP_ID, secret: env.TUBETIME_FACEBOOK_APP_SECRET } : null,
  mail: {
    resendKey: env.RESEND_API_KEY || null,
    from: env.TUBETIME_MAIL_FROM || 'TubeTime <onboarding@resend.dev>',
    logFile: env.TUBETIME_MAIL_LOG_FILE || null, // dev/test only: where to write emails instead of sending
  },
};
