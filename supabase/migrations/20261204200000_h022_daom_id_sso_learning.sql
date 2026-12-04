-- H022 Wave 2: DAOM Learning Bidirectional SSO & Revocable Sessions
-- Compatible con Cloudflare D1, SQLite y PostgreSQL (100% aditiva e idempotente)

CREATE TABLE IF NOT EXISTS user_sessions (
  sid TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  daom_id_sub TEXT,
  sso_sid TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_daom_id_sub ON user_sessions(daom_id_sub);
CREATE INDEX IF NOT EXISTS idx_user_sessions_sso_sid ON user_sessions(sso_sid);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expires_at ON user_sessions(expires_at);

CREATE TABLE IF NOT EXISTS daom_sso_consumed_jtis (
  jti TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  consumed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_daom_sso_consumed_jtis_expires ON daom_sso_consumed_jtis(expires_at);

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_auth_identities_user_provider
  ON user_auth_identities(user_id, provider);
