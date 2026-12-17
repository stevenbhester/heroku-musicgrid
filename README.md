# MusicGrid

The daily music trivia grid at [musicgrid.stevenhester.com](https://musicgrid.stevenhester.com). Name a song for every square that fits both its artist and its category. Deeper cuts score more.

Static site on GitHub Pages. All data comes from the MusicGrid API on Heroku (`music-grid-io-42616e204fd3.herokuapp.com`).

## Pages

| URL | File | Script |
| --- | --- | --- |
| `/` | `index.html` | `js/grid-game.js` (daily mode) |
| `/play-custom-grid?custom_grid_id=N` | `play-custom-grid.html` | `js/grid-game.js` (custom mode) |
| `/grid-builder/` | `grid-builder/index.html` | none |
| `/grid-builder/spotify-login` | `grid-builder/spotify-login.html` | `js/gb-spotifyLogin.js` |
| `/grid-builder/artist-selection` | `grid-builder/artist-selection.html` | `js/gb-artistSelect.js` |

All of these share one stylesheet, `css/mg.css`, and the self-hosted Archivo font in `fonts/` (SIL Open Font License, see `fonts/ARCHIVO-OFL.txt`).

Older pages (`old.html`, `v2.html`, `admin.html`, `grid-builder/manual-artist-pick.html`, `grid-builder/interactTest.html`) still use their original CSS and scripts.

## How the game talks to the API

`js/grid-game.js` picks its endpoints from `<body data-mode="...">`:

| | Daily | Custom |
| --- | --- | --- |
| Grid id | `GET /latest-grid` | `custom_grid_id` URL param |
| Grid data | `POST /grid-data` | `POST /custom-grid-data` |
| Check a guess | `POST /check-answer` | `POST /check-custom-answer` |
| Easy-mode hint | `POST /get-cheat-preview-url` | `POST /get-custom-cheat-preview-url` |
| Leaderboard id | grid id | `custom_grid_id + 100` (string concatenation, kept for existing leaderboards) |

Search (`POST /search`), scores (`POST /scores`) and score submission (`POST /submit-score`) are shared.

Game progress is saved in `localStorage` under `musicgrid:<mode>:<gridId>`, so a refresh doesn't lose a game in progress.

## Local development

Any static server works, but GitHub Pages resolves extensionless URLs (`/play-custom-grid`) to `.html` files, so use one that does the same, or open the `.html` paths directly.

```
npx eslint .
```

## Last Mile feedback (`/lm`)

Last Mile (the delivery puzzle game) sends bug reports and feedback from inside the game to
`POST /lm/feedback`. Each one is filed as an issue in a private GitHub repo
(`stevenbhester/last-mile-feedback` by default), with its screenshot and game log committed under
`reports/<date>_<id>/` and linked from the issue. It reuses Frontiers Celestia's report pipeline
(`frontiers/github.js`, `reports.js`, `ratelimit.js`, `text.js`): rate limits per address and per day,
de-duplication of retries, and every bit of player text fenced in code blocks. Last Mile's own fields
and issue format are in `lastmile/`.

Settings (Heroku config vars):

| Var | |
| --- | --- |
| `LM_GITHUB_TOKEN` | A fine-grained token for the feedback repo only: Contents read/write, Issues read/write. Without it, `/lm/feedback` answers 503. |
| `LM_GITHUB_REPO` | Default `stevenbhester/last-mile-feedback` |
| `LM_REPORTS_PER_IP_HOUR`, `LM_REPORTS_PER_IP_DAY`, `LM_REPORTS_PER_DAY`, `LM_DEDUPE_HOURS` | Defaults 10, 30, 300, 24 |

`GET /lm/health` says whether reports are being filed (`{"ok": true, "filing": true}`).

### Tester estimates (`/lm/testers`, `/lm/me`)

`lastmile/skill.js` works out, from the play records, each tester's estimated skill (out of 100), their grit
(how likely they are to push on without asking for help), how they do against par, and where they stand. Par
is each job's usual time, hints and tries from 25 simulated players (`lastmile/job_par.json`, written by
`drop-order/tools/engine/par_sim.py`; `job_weights.json` is how hard each job is). The same simulated players
stand in the field with the testers. How it's all worked out is at the top of `skill.js`.

- `GET /lm/testers` (the admin key, and only from stevenhester.com, like `/lm/ratings`): every tester's numbers,
  for the stats page.
- `POST /lm/me` with `{"device": "<32 hex>"}`: that phone's own numbers, for the game's "Show my data". It says
  nothing of how many testers there are, and never sends par. 60 an hour per address (`mePerIpHour`).

`node lastmile/skill.test.js` checks both on an in-memory store.

### Level ratings (`/lm/ratings`)

Testers who turn on "Rate levels" in Last Mile send a rating after each level (difficulty, fun and
frustration out of 5, a few descriptors, an optional note) with what the game counted while they played
(wrong moves, undos, hints, restarts, time). `POST /lm/ratings` keeps each one in Postgres, in the table
`lm_level_ratings` (made on first use; `DATABASE_URL` is the app's own). The game's random `id` makes a
retry harmless. `device` and `session` are random ids the game made up: nothing says who anyone is, and no
address is stored.

`GET /lm/ratings?since=<ISO time>&limit=<n>` hands them back, oldest first, to whoever sends the app's
`ADMIN_KEY` as `x-admin-key`. Last Mile's `tools/ratings.py` uses it, and so does the key-gated chart at
https://www.stevenhester.com/last-mile/stats/ (only stevenhester.com may read them from a browser). Reads are
capped at 120 an hour per address, so the key can't be guessed. `LM_RATINGS_PER_IP_HOUR` (default
600) caps how many one address may send.

## Snuffed (`/sv`)

Snuffed is a fantasy league for the TV show Survivor, played at stevenhester.com/survivor (pages in
`stevenbhester/stevenhester-com` under `/survivor`). Friends join a league with a code, a name and a 4 to 8
digit PIN; there are no emails or accounts.

- `survivor/engine.js` is the whole game as plain functions with no database, clock or randomness of its own:
  the draft, lineups, parchments, idols and extra votes, free agents, trades, duels and scoring.
- `survivor/index.js` is sign-in, storage and HTTP. Its header comment lists the routes.
- `survivor/season51.js` is the built-in Survivor 51 replay (episodes 1 to 12; the commissioner enters the finale).

A league is one row of `sv_leagues` (created on first use in the app's Postgres): its whole state as JSON,
changed under a row lock. Scores are worked out again on every read, so a corrected episode result fixes
every total.

```
node --test survivor/engine.test.js
```

`SV_LEAGUES_PER_IP_DAY` (default 20) caps how many leagues one address can create in a day.
