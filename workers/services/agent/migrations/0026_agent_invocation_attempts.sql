-- 重试所关联的原始动作标识；保留原审批和首次执行回执。
ALTER TABLE agent_tool_invocation ADD COLUMN parent_invocation_id TEXT;
-- 本次状态转换的唯一标记，防止未更新状态却写入回执
ALTER TABLE agent_tool_invocation ADD COLUMN transition_token TEXT;
-- 已审批动作的执行者标识，用于判定租约释放权限
ALTER TABLE agent_tool_invocation ADD COLUMN execution_owner TEXT;
CREATE INDEX idx_agent_invocation_attempts ON agent_tool_invocation(parent_invocation_id, id)
  WHERE parent_invocation_id IS NOT NULL;

-- An interrupted intent and its correction event commit together. Approval settlements
-- set a new transition_token and already emit their own, richer event in the same batch.
CREATE TRIGGER agent_interrupted_tool_event AFTER UPDATE OF status ON agent_tool_invocation
WHEN OLD.status = 'RUNNING' AND NEW.status = 'UNKNOWN' AND NEW.transition_token IS OLD.transition_token
BEGIN
  INSERT INTO agent_event (conversation_id, run_version, event_type, data_content)
  VALUES (NEW.conversation_id, NEW.run_version, 'tool_unknown',
    json_object('invocationId', NEW.invocation_id, 'tool', NEW.tool_name, 'error', NEW.error_message));
END;
