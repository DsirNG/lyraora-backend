-- 会话轮次：每次有效提交对应一条记录；既有会话只为未结束的轮次补记录。
CREATE TABLE agent_turn (
  -- 所属会话，随会话删除
  conversation_id INTEGER NOT NULL REFERENCES agent_conversation(id) ON DELETE CASCADE,
  -- 会话内单调递增的执行版本
  run_version INTEGER NOT NULL,
  -- 本次原子认领的唯一标记
  claim_id TEXT NOT NULL UNIQUE,
  -- 客户端一次提交的幂等标识，兼容旧客户端留空
  client_turn_id TEXT,
  -- 当前工具批次及续跑计数，终态清空
  batch_json TEXT,
  -- 待派发的推理与语言设置，终态清空
  dispatch_json TEXT,
  -- 最近一次确认入队的时间
  dispatched_at TEXT,
  -- 轮次创建时间
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (conversation_id, run_version),
  UNIQUE (conversation_id, client_turn_id)
);
CREATE INDEX idx_agent_turn_pending ON agent_turn(created_at)
  WHERE dispatch_json IS NOT NULL;

-- 当前执行者的唯一租约标识
ALTER TABLE agent_conversation ADD COLUMN run_lease_owner TEXT;
-- 同一轮内成功领取租约的次数
ALTER TABLE agent_conversation ADD COLUMN run_lease_generation INTEGER NOT NULL DEFAULT 0;

-- Older running turns have no persisted dispatch payload: retain the legacy execution
-- path, but allow them to save their next checkpoint after a rolling update.
INSERT INTO agent_turn (conversation_id, run_version, claim_id)
SELECT id, run_version, 'legacy:' || id || ':' || run_version FROM agent_conversation
WHERE status IN ('running','awaiting_approval');

-- Keep only the idempotency identity after completion, not a second copy of the arguments.
CREATE TRIGGER agent_turn_retire AFTER UPDATE OF status ON agent_conversation
WHEN OLD.status IN ('running','awaiting_approval') AND NEW.status IN ('ready','failed')
BEGIN
  UPDATE agent_turn SET batch_json = NULL, dispatch_json = NULL
  WHERE conversation_id = OLD.id AND run_version = OLD.run_version;
END;
