const { Pool } = require("pg");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : false,
});

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      google_id TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      avatar_url TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS games (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      date DATE NOT NULL,
      word TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'playing', -- playing | won | lost
      guess_count INTEGER,
      duration_seconds INTEGER,
      started_at TIMESTAMPTZ DEFAULT NOW(),
      completed_at TIMESTAMPTZ,
      UNIQUE(user_id, date, mode)
    );

    -- Add session_id column if it doesn't exist (idempotent)
    ALTER TABLE games ADD COLUMN IF NOT EXISTS session_id TEXT;

    -- Add mode column (daily | practice)
    ALTER TABLE games ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'daily';
    ALTER TABLE games ADD COLUMN IF NOT EXISTS score INTEGER;

    -- Fix: drop old unique constraint (daily only), add partial index for daily uniqueness
    ALTER TABLE games DROP CONSTRAINT IF EXISTS games_user_id_date_key;
    CREATE UNIQUE INDEX IF NOT EXISTS games_user_daily_unique ON games (user_id, date) WHERE mode = 'daily';

    CREATE TABLE IF NOT EXISTS guesses (
      id SERIAL PRIMARY KEY,
      game_id INTEGER REFERENCES games(id) ON DELETE CASCADE,
      guess TEXT NOT NULL,
      result JSONB NOT NULL,
      guessed_at TIMESTAMPTZ DEFAULT NOW()
    );

    -- Pin each day's answer so roster and avatar syncs cannot change it mid-day.
    CREATE TABLE IF NOT EXISTS daily_answers (
      date DATE PRIMARY KEY,
      word TEXT NOT NULL
    );

    -- Explicit sound-control changes, including anonymous players.
    CREATE TABLE IF NOT EXISTS sound_toggle_events (
      id BIGSERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      enabled BOOLEAN NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS sound_toggle_events_created_at_idx ON sound_toggle_events (created_at);

    -- Employee roster: Rippling owns title/tenure/active, roster.csv owns the rest
    CREATE TABLE IF NOT EXISTS employees (
      id SERIAL PRIMARY KEY,
      name TEXT,                          -- preferred display name (used by the game)
      rippling_name TEXT UNIQUE NOT NULL, -- match key for weekly Rippling syncs
      email TEXT UNIQUE,
      title TEXT,
      tenure_months INTEGER,
      department TEXT,
      manager TEXT,
      slack_display_name TEXT,
      slack_title TEXT,
      avatar_url TEXT,
      active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  console.log("DB migrated ✓");
}

module.exports = { pool, migrate };
