-- Only summaries need an index entry; normal turns incur no extra index writes.
CREATE INDEX idx_agent_compaction_lookup ON agent_message(conversation_id, id DESC)
  WHERE kind = 'compaction';

-- A missing checkpoint must not scan every streamed delta from the previous turn.
CREATE INDEX idx_agent_delivery_lookup ON agent_event(conversation_id, run_version, id DESC)
  WHERE event_type = 'delivery_checkpoint';
