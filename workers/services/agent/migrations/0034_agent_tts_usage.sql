-- Voice-reply (TTS) usage ledger. Azure rows in reserved/success status are
-- charged against the self-imposed monthly budget (owner reserve included);
-- failed rows release their characters. Edge rows are recorded for
-- visibility only and never count toward the Azure budget.
CREATE TABLE IF NOT EXISTS agent_tts_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  provider TEXT NOT NULL,
  voice TEXT NOT NULL,
  chars INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_tts_usage_provider_created_idx
  ON agent_tts_usage (provider, created_at);
CREATE INDEX IF NOT EXISTS agent_tts_usage_user_created_idx
  ON agent_tts_usage (user_id, created_at);
