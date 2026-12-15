-- 扩展联网搜索配置为多密钥池：支持单密钥使用率阈值自动切换与故障转移。
ALTER TABLE agent_web_settings
  -- 单密钥积分使用率达到该百分比（10–100，默认 90）时自动切换至下一顺位可用密钥。
  ADD COLUMN switch_threshold_percent INTEGER NOT NULL DEFAULT 90
  CHECK (switch_threshold_percent BETWEEN 10 AND 100);

-- 平台联网搜索 Tavily API 密钥池；密钥密文使用 AES-GCM 版本化加密存储，只进不出。
CREATE TABLE IF NOT EXISTS agent_web_search_keys (
  -- 密钥唯一标识（如 key_<uuid> 或 default）。
  id TEXT PRIMARY KEY,
  -- 管理员可读的密钥备注名称（如“主账号-Personal”）。
  name TEXT NOT NULL,
  -- Tavily API Key 的版本化 AES-GCM 密文。
  encrypted_api_key TEXT NOT NULL,
  -- 是否参与轮换池：0 停用，1 启用。
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  -- 优先级排序值，越小越优先使用。
  sort_order INTEGER NOT NULL DEFAULT 0,
  -- 最近一次从 Tavily /usage 同步或累计的有效已用积分缓存，NULL 表示尚未查询。
  cached_used INTEGER,
  -- 最近一次从 Tavily /usage 同步的有效总额度积分缓存，NULL 表示尚未查询。
  cached_limit INTEGER,
  -- 最近一次从 Tavily /usage 同步的套餐名称缓存（如 Researcher）。
  cached_plan TEXT,
  -- 最近一次同步 /usage 的 UTC ISO 8601 时间。
  usage_checked_at TEXT,
  -- 最近一次实际用于搜索/读取的 UTC ISO 8601 时间。
  last_used_at TEXT,
  -- 最近一次调用异常摘要（如 429 限流或额度耗尽），调用成功后清空。
  last_error TEXT,
  -- 最后维护该密钥的管理员用户 ID。
  updated_by INTEGER NOT NULL,
  -- 创建时间，UTC ISO 8601。
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- 最后修改时间，UTC ISO 8601。
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- 按启用状态与优先级顺序快速选取候选密钥。
CREATE INDEX IF NOT EXISTS idx_agent_web_search_keys_order
  ON agent_web_search_keys (enabled DESC, sort_order ASC, created_at ASC);

-- 平滑迁移原单例表已保存的密钥至密钥池首项。
INSERT OR IGNORE INTO agent_web_search_keys (
  id, name, encrypted_api_key, enabled, sort_order, updated_by, created_at, updated_at
)
SELECT
  'default', '默认密钥', encrypted_api_key, 1, 0, updated_by, updated_at, updated_at
FROM agent_web_settings
WHERE id = 1 AND encrypted_api_key IS NOT NULL AND encrypted_api_key <> '';
