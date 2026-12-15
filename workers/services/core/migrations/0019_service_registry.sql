-- Core 拥有的动态 HTTP 服务目录，不参与网关业务路由和部署绑定。
CREATE TABLE admin_registered_services (
 id TEXT PRIMARY KEY, -- 服务登记 UUID
 name TEXT NOT NULL, -- 环境内唯一服务名称
 environment TEXT NOT NULL, -- 部署环境标识
 owner TEXT NOT NULL, -- 运维负责人说明，不作为权限依据
 description TEXT NOT NULL, -- 服务用途说明
 health_url TEXT NOT NULL, -- 允许域名内的 HTTPS 健康地址，不允许凭据和查询串
 interval_seconds INTEGER NOT NULL CHECK(interval_seconds BETWEEN 60 AND 3600), -- 探测周期秒数
 failure_threshold INTEGER NOT NULL CHECK(failure_threshold BETWEEN 1 AND 10), -- 标为不可用的连续失败次数
 lifecycle TEXT NOT NULL CHECK(lifecycle IN ('active','paused','disabled','removed')), -- 监控启用、暂停、停用或注销；注销保留历史
 revision INTEGER NOT NULL, -- 乐观锁版本；编辑使旧探测结果失效
 failures INTEGER NOT NULL DEFAULT 0, -- 连续失败计数，成功后归零
 last_checked_at TEXT, -- 最近完成探测 UTC 时间
 last_success_at TEXT, -- 最近成功探测 UTC 时间
 latency_ms REAL, -- 最近请求头响应耗时毫秒
 http_status INTEGER, -- 最近 HTTP 状态码，无响应时为空
 reason TEXT, -- 归一化原因，不保存远端响应内容
 next_check_at TEXT NOT NULL, -- 下次应执行时间 UTC
 lease_until TEXT, -- 并发定时任务的认领租约到期时间 UTC
 lease_token TEXT, -- 本轮认领令牌，隔离过期执行者
 updated_at TEXT NOT NULL, -- 登记信息最近修改 UTC 时间
 updated_by INTEGER NOT NULL -- 最近修改的管理员 ID
);
CREATE UNIQUE INDEX idx_registered_services_name_env ON admin_registered_services(name, environment) WHERE lifecycle <> 'removed';
CREATE INDEX idx_registered_services_due ON admin_registered_services(lifecycle, next_check_at, lease_until);
-- 每个服务最多保留最近 100 次探测，并清除超过 30 天的历史。
CREATE TABLE admin_service_probe_history (
 id INTEGER PRIMARY KEY AUTOINCREMENT, -- 探测记录流水
 service_id TEXT NOT NULL REFERENCES admin_registered_services(id), -- Core 内部服务登记 ID
 checked_at TEXT NOT NULL, -- 本次完成 UTC 时间
 success INTEGER NOT NULL, -- HTTP 2xx 为 1，其余为 0
 latency_ms REAL NOT NULL, -- 请求头耗时毫秒
 http_status INTEGER, -- 无响应时为空
 reason TEXT NOT NULL -- 归一化故障原因，不包含响应正文和异常堆栈
);
CREATE INDEX idx_service_probe_history_service ON admin_service_probe_history(service_id, id DESC);
CREATE INDEX idx_service_probe_history_time ON admin_service_probe_history(checked_at);
