const { Pool } = require('pg');
const { DATABASE_URL } = require('./config');

// Shares music-grid's Postgres. Tables are all prefixed tt_ so they can't collide with its own.
const local = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL || '');
const pool = new Pool({
  connectionString: DATABASE_URL,
  max: 4, // the database's connection limit is shared with the rest of music-grid
  ssl: process.env.PGSSLMODE === 'disable' || local ? false : { rejectUnauthorized: false }, // Heroku Postgres
});
pool.on('error', e => console.error('[db] idle connection error:', e.message));

// Idempotent schema. Emails are stored lowercased; tokens are stored only as SHA-256 hashes.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS tt_users (
  id BIGSERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE CHECK (email = lower(email)),
  name TEXT,
  password_hash TEXT,
  email_verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS tt_identities (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id BIGINT NOT NULL REFERENCES tt_users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, subject)
);
CREATE TABLE IF NOT EXISTS tt_sessions (
  token_hash BYTEA PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES tt_users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS tt_sessions_user ON tt_sessions (user_id);
CREATE TABLE IF NOT EXISTS tt_user_tokens (
  token_hash BYTEA PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES tt_users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('verify', 'reset')),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS tt_oauth_states (
  state_hash BYTEA PRIMARY KEY,
  provider TEXT NOT NULL,
  verifier TEXT NOT NULL,
  return_to TEXT,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS tt_children (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS tt_memberships (
  child_id BIGINT NOT NULL REFERENCES tt_children(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES tt_users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'carer')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (child_id, user_id)
);
CREATE INDEX IF NOT EXISTS tt_memberships_user ON tt_memberships (user_id);
CREATE TABLE IF NOT EXISTS tt_invites (
  token_hash BYTEA PRIMARY KEY,
  child_id BIGINT NOT NULL REFERENCES tt_children(id) ON DELETE CASCADE,
  created_by BIGINT NOT NULL REFERENCES tt_users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'carer' CHECK (role IN ('owner', 'carer')),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  used_by BIGINT REFERENCES tt_users(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS tt_events (
  id BIGSERIAL PRIMARY KEY,
  child_id BIGINT NOT NULL REFERENCES tt_children(id) ON DELETE CASCADE,
  at TIMESTAMPTZ NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('new', 'same')),
  side TEXT NOT NULL CHECK (side IN ('L', 'R')),
  length_cm NUMERIC(5,1),
  note TEXT,
  created_by BIGINT REFERENCES tt_users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tt_events_child_at ON tt_events (child_id, at);
`;

// Runs once; retried on the next request if it fails, so a database blip never crashes music-grid.
let ready = null;
function migrate() {
  if (!ready) ready = pool.query(SCHEMA).catch(e => { ready = null; throw e; });
  return ready;
}

// Housekeeping: drop expired sessions, tokens and OAuth states.
async function sweep() {
  await pool.query(`DELETE FROM tt_sessions WHERE expires_at < now();
    DELETE FROM tt_user_tokens WHERE expires_at < now() - interval '1 day';
    DELETE FROM tt_oauth_states WHERE expires_at < now();
    DELETE FROM tt_invites WHERE expires_at < now() - interval '30 days';`);
}

module.exports = { pool, migrate, sweep };
