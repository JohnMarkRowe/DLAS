-- Migration for an already-deployed database (Dec 2026):
-- double opt-in + /subscribe rate limiting.
-- Run once:  wrangler d1 execute dlas-alerts --file=migration-2026-12-double-opt-in.sql
-- Existing 'active' subscribers are untouched and keep receiving alerts.

ALTER TABLE subscribers ADD COLUMN confirm_token TEXT;
ALTER TABLE subscribers ADD COLUMN confirm_expires_at TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_subscribers_confirm_token
  ON subscribers (confirm_token);

CREATE TABLE IF NOT EXISTS subscribe_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  attempted_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attempts_scope_key_time
  ON subscribe_attempts (scope, key, attempted_at);
