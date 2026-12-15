-- 网关独立配置快照。只允许写入经过校验的网关策略，不保存共享凭据。
CREATE TABLE IF NOT EXISTS gateway_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1), -- 单例标识
  revision INTEGER NOT NULL CHECK (revision >= 0), -- 配置版本
  policy TEXT NOT NULL CHECK (json_valid(policy)), -- 网关策略白名单字段
  verified_at INTEGER NOT NULL -- 最近成功核对的时间（毫秒）
);
