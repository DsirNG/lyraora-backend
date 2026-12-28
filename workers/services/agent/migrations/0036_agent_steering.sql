-- 同一会话、同一执行轮次的补充指令按客户端标识去重，普通消息不参与索引。
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_steering_key ON agent_message(conversation_id,run_version,invocation_id)
  WHERE kind='message' AND invocation_id GLOB 'steer:*';
