-- Operational samples only: no security audit trail, raw paths, user IDs, IPs, bodies or request headers.
CREATE TABLE log_sample (
  id INTEGER PRIMARY KEY,
  delivery TEXT NOT NULL UNIQUE,
  received_minute INTEGER NOT NULL,
  occurred_at TEXT NOT NULL,
  service TEXT NOT NULL,
  method TEXT NOT NULL,
  route TEXT NOT NULL,
  status INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  trace_id TEXT NOT NULL
);
-- IDs are assigned by SQLite. Removing gaps can reduce retention, never increase it.
CREATE TRIGGER trim_samples AFTER INSERT ON log_sample BEGIN
  DELETE FROM log_sample WHERE id <= NEW.id - 3000;
END;
CREATE TABLE log_read_budget (id INTEGER PRIMARY KEY CHECK(id=1), day INTEGER NOT NULL, used INTEGER NOT NULL);
