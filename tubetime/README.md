# TubeTime

A gentle NG tube log for parents and carers. It's the multi-family version of TaraTube (`/tt` + stevenhester.com/taratube), with real accounts.

It runs inside the music-grid Heroku app, mounted in `server.js` at **`/tubetime`**, and shares music-grid's Postgres. Its tables all start with `tt_` and its config vars with `TUBETIME_`, so it can't collide with anything else in the app.

Live at `https://music-grid-io-42616e204fd3.herokuapp.com/tubetime/`.

- Log each placement: new tube or re-drop, left or right, length, notes. Big timers show time since the new tube and since the last drop.
- Stats and records: longest stretch, tube lifespan, re-drops per tube, sides, drops per day, time of day.
- Accounts: Google, Facebook, or email and password.
- Several children per account. Share a child with a partner, grandparent or nurse using a one-time invite link. **Owners** can invite, rename and delete; **carers** can log and edit entries.
- Download all your data, or delete your account.

## Files

| Path | What |
| --- | --- |
| `index.js` | The Express sub-app music-grid mounts. It has its own proxy settings, security headers and error handling. |
| `lib/auth.js` | Sign-up, login, email verification, resets, Google/Facebook, sessions |
| `lib/api.js` | Children, sharing, invites, the log, export |
| `lib/security.js` | Password hashing, cookies, rate limits, CSRF and header policy |
| `lib/db.js` | Pool and `tt_*` schema (created on first request) |
| `public/` | Pages (`pages/*.html` are templates: `{{BASE}}`, `{{APP_NAME}}`, `{{BRAND}}`), scripts, styles |
| `test/smoke.js` | 18 end-to-end checks against a real Postgres |
| `scripts/import-taratube.js` | Copies Tara's existing `taratube_events` into a child |

## Run locally

From the music-grid repo root:

```bash
createdb tubetime
DATABASE_URL=postgres://localhost/tubetime node tubetime/test/serve.js
```

Open http://localhost:3000/tubetime/. Without `RESEND_API_KEY`, confirmation and reset emails are printed in the terminal, so copy the link from there.

```bash
DATABASE_URL=postgres://localhost/tubetime node tubetime/test/smoke.js
```

## Config vars (on the music-grid Heroku app)

| Var | |
| --- | --- |
| `TUBETIME_URL` | **Required.** Full public URL including the path: `https://music-grid-io-42616e204fd3.herokuapp.com/tubetime`. Its domain is the only allowed origin for sign-in POSTs. Its path is the mount path. |
| `RESEND_API_KEY` | **Required for sign-ups.** Sends verification and reset emails via [Resend](https://resend.com) (the free tier is plenty). |
| `TUBETIME_MAIL_FROM` | e.g. `TubeTime <tubetime@stevenhester.com>` once that domain is verified in Resend. Until then it defaults to `onboarding@resend.dev`, which only delivers to your own Resend account's address. |
| `TUBETIME_GOOGLE_CLIENT_ID` / `_SECRET` | Optional. Google Cloud Console → Credentials → OAuth client (Web). Redirect URI: `<TUBETIME_URL>/auth/google/callback`. Publish the consent screen (not "Testing") before the public can use it. |
| `TUBETIME_FACEBOOK_APP_ID` / `_SECRET` | Optional. Meta for Developers → Facebook Login. Redirect URI: `<TUBETIME_URL>/auth/facebook/callback`. Going live needs a privacy policy URL (`<TUBETIME_URL>/privacy`) and data-deletion instructions (Settings → Delete account). |
| `TUBETIME_NAME` | Optional rename (default `TubeTime`). |

Each sign-in button only shows once its provider is configured.

### Moving Tara's history over

Sign up in TubeTime first, then:

```bash
heroku run -a music-grid-io node tubetime/scripts/import-taratube.js you@example.com Tara
```

The old `/tt` passcode API keeps working, so stevenhester.com/taratube is unaffected.

### Nicer address later

To use something like `tubetime.stevenhester.com`, add it as a custom domain on the Heroku app, point a CNAME at it, and change `TUBETIME_URL`. Automatic SSL needs a paid dyno type (Basic or above), not Eco. Also update the Google and Facebook redirect URIs.

## How security works

| Area | What it does |
| --- | --- |
| Passwords | scrypt (N=2^15, r=8, p=1) with a random salt per user, via Node's built-in crypto. The parameters are stored with each hash so they can be raised later. Unknown emails still run a hash, so response time doesn't reveal which accounts exist. Minimum 10 characters, and obvious ones are refused. |
| Sessions | 256-bit random token in an `HttpOnly; Secure; SameSite=Lax` cookie with the `__Host-` prefix. Only its SHA-256 hash is stored, so a database leak doesn't hand out live sessions. Sessions last 30 days and extend while in use. Password changes and resets sign out other devices. |
| CSRF | SameSite cookies, plus every POST/PATCH/DELETE must carry an `Origin` matching `APP_URL`. |
| Email links | Verification, reset and invite tokens are random, stored only as hashes, single-use and time-limited (2 days, 1 hour, 7 days). The pages POST the token, so link scanners that pre-open emails can't use it up. |
| Enumeration | Sign-up, forgot-password and resend all give the same answer whether or not the email has an account. |
| Rate limits | Login: 10 per email and 50 per IP every 15 minutes. Emails, sign-ups and invites are capped too. (In memory, so they reset on restart and assume one dyno.) |
| Google / Facebook | Authorization-code flow with `state` bound to a short-lived cookie (stops login CSRF), PKCE for Google, and `appsecret_proof` for Facebook. Accounts link by email only when the provider says it's verified. If someone had signed up with that email but never confirmed it, their unconfirmed password is wiped, which blocks "pre-account takeover". |
| Access control | Every child route checks membership. Event updates and deletes are scoped to `child_id` too. Other families' ids return 404, not 403. |
| Headers | Strict CSP (no inline scripts), HSTS, `frame-ancestors 'none'`, nosniff, `Referrer-Policy: same-origin` (keeps tokens in URLs from leaking). |
| XSS | All user text is escaped before rendering, and the CSP blocks inline script as a backstop. |

**Before launch:** this is health information about children. Add a real privacy policy (`public/pages/privacy.html` is a plain-language draft). In the US, the FTC's Health Breach Notification Rule covers consumer health apps like this, and in the UK/EU it's special-category data under GDPR. Heroku Postgres is encrypted at rest. The data shares a database with music-grid, so anyone with music-grid database access can read it.
