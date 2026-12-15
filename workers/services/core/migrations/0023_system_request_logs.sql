-- 系统请求日志表：记录网关聚合的错误（4xx/5xx）、慢请求及脱敏上下文，供管理后台免登 Cloudflare 排查问题
CREATE TABLE IF NOT EXISTS admin_system_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at TEXT NOT NULL,           -- 发生时间（UTC ISO-8601）
  level TEXT NOT NULL,                 -- 日志级别：ERROR / WARN / INFO
  service TEXT NOT NULL,               -- 目标微服务名（gateway / core / agent / content-automation / payment / platform-integration / bloghtml-preview）
  method TEXT NOT NULL,                -- HTTP 方法
  path TEXT NOT NULL,                  -- 请求路径（已剔除敏感 query 参数）
  route_pattern TEXT NOT NULL,         -- 匹配的路由模板
  status INTEGER NOT NULL,             -- HTTP 状态码
  latency_ms REAL NOT NULL,            -- 请求耗时（毫秒）
  trace_id TEXT NOT NULL,              -- 链路追踪 ID
  request_id TEXT NOT NULL DEFAULT '', -- 请求唯一 ID
  user_id INTEGER,                     -- 触发用户 ID（匿名请求为空）
  client_ip TEXT NOT NULL DEFAULT '',  -- 边缘客户端 IP
  user_agent TEXT NOT NULL DEFAULT '', -- 客户端 User-Agent 摘要
  message TEXT NOT NULL DEFAULT ''     -- 脱敏后的错误原因或响应摘要
);

CREATE INDEX IF NOT EXISTS idx_admin_system_logs_time ON admin_system_logs(occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_admin_system_logs_service ON admin_system_logs(service, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_system_logs_level ON admin_system_logs(level, occurred_at DESC);
