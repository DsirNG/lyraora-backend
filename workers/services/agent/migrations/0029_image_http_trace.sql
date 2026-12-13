CREATE TABLE IF NOT EXISTS agent_image_http_trace (
 id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER NOT NULL REFERENCES agent_conversation(id) ON DELETE CASCADE,
 run_version INTEGER NOT NULL, invocation_id TEXT NOT NULL, trace_json TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS image_http_trace_lookup ON agent_image_http_trace(conversation_id,run_version,invocation_id,id);
