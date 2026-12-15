-- 主会话推理的预算快照与计量同写；删除会话不影响待补记的账单。
-- 主会话标识，旧记录、摘要、子任务等辅助调用留空。
ALTER TABLE agent_model_charge ADD COLUMN context_conversation_id INTEGER;
-- 上下文窗口、预留、估算分项、实际输入等数值，不含文本或请求参数。
ALTER TABLE agent_model_charge ADD COLUMN context_json TEXT;
CREATE INDEX idx_agent_context_latest ON agent_model_charge(context_conversation_id, created_at DESC)
  WHERE context_conversation_id IS NOT NULL;

-- 自动复盘的局部记忆。显式用户记忆继续存于 agent_memory；分支不复制推断内容。
CREATE TABLE agent_context_memory (
  -- 本地记忆标识
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- 归属用户标识
  user_id INTEGER NOT NULL,
  -- 来源会话标识，删除会话时移除
  conversation_id INTEGER NOT NULL REFERENCES agent_conversation(id) ON DELETE CASCADE,
  -- 来源用户消息标识，回退删除来源时一并移除
  message_id INTEGER NOT NULL REFERENCES agent_message(id) ON DELETE CASCADE,
  -- 稳定的记忆主题键
  memory_key TEXT NOT NULL,
  -- 记忆分类
  kind TEXT NOT NULL,
  -- 校验后的记忆正文
  content TEXT NOT NULL,
  -- 同义检索词
  tags TEXT NOT NULL,
  -- 按关键词命中的次数
  hit_count INTEGER NOT NULL DEFAULT 0,
  -- 最近召回时间
  last_used_at TEXT,
  -- 首次写入时间
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  -- 最新有效变更时间
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(user_id, conversation_id, memory_key)
);
CREATE INDEX idx_agent_context_memory_message ON agent_context_memory(message_id);
CREATE INDEX idx_agent_context_memory_conversation ON agent_context_memory(conversation_id, updated_at DESC);
