-- 模型用量待记账表：仅保留计费元数据，不存提示词、正文或凭据。
-- It must outlive a deleted conversation if the corresponding Core acknowledgement was lost.
CREATE TABLE agent_model_charge (
  -- 单次模型调用的唯一计费标识，补记时复用
  model_call_id TEXT PRIMARY KEY,
  -- 发给 Core 的用量和计费参数
  charge_json TEXT NOT NULL,
  -- 用量记录创建时间
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  -- 允许下一次尝试补记的时间
  retry_after TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 minute')),
  -- 收到 Core 确认的时间，未确认时为空
  delivered_at TEXT
);
CREATE INDEX idx_agent_pending_charge ON agent_model_charge(retry_after) WHERE delivered_at IS NULL;
