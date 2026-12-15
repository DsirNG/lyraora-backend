-- 本服务接收并本地加密保存的全局共享运行配置快照；用户请求仅读本地缓存与本表，不跨服务查询。
CREATE TABLE admin_shared_runtime_settings (
 id INTEGER PRIMARY KEY CHECK(id=1), -- 单例全局共享快照记录
 shared_revision INTEGER NOT NULL CHECK(shared_revision>=0), -- 来自控制面的全局共享版本号
 encrypted_values TEXT NOT NULL, -- 使用本服务运行时密钥 AES-GCM 加密的共享配置键值
 synced_at TEXT NOT NULL -- UTC 同步写入时间
);

-- 集群级控制面配置（shared 全局共享配置、gateway 网关动态治理配置）；由 Core 统一持久化。
CREATE TABLE admin_cluster_settings (
 scope TEXT PRIMARY KEY CHECK(scope IN ('shared','gateway')), -- 控制面配置域标识
 revision INTEGER NOT NULL CHECK(revision>0), -- 乐观锁版本号
 encrypted_values TEXT NOT NULL, -- AES-GCM 加密的配置键值，不含根密钥
 updated_at TEXT NOT NULL, -- UTC 修改时间
 updated_by INTEGER NOT NULL, -- 管理员账号标识
 changed_keys TEXT NOT NULL -- 本次变更的字段名列表 JSON，不含字段值
);

-- 集群控制面配置变更审计，仅存操作元数据与字段名。
CREATE TABLE admin_cluster_settings_audit (
 id INTEGER PRIMARY KEY AUTOINCREMENT, -- 审计流水自增主键
 scope TEXT NOT NULL, -- 控制面配置域标识（shared 或 gateway）
 revision INTEGER NOT NULL, -- 对应成功保存的版本号
 updated_at TEXT NOT NULL, -- UTC 修改时间
 updated_by INTEGER NOT NULL, -- 操作管理员账号标识
 changed_keys TEXT NOT NULL -- 修改的配置字段名列表 JSON
);

CREATE TRIGGER admin_cluster_settings_insert_audit AFTER INSERT ON admin_cluster_settings BEGIN
 INSERT INTO admin_cluster_settings_audit(scope, revision, updated_at, updated_by, changed_keys)
 VALUES(NEW.scope, NEW.revision, NEW.updated_at, NEW.updated_by, NEW.changed_keys);
END;

CREATE TRIGGER admin_cluster_settings_update_audit AFTER UPDATE ON admin_cluster_settings BEGIN
 INSERT INTO admin_cluster_settings_audit(scope, revision, updated_at, updated_by, changed_keys)
 VALUES(NEW.scope, NEW.revision, NEW.updated_at, NEW.updated_by, NEW.changed_keys);
END;

-- 网关按 UTC 分钟与下游服务聚合的请求流量指标；由网关异步批量刷入，不阻塞实时请求。
CREATE TABLE admin_gateway_traffic_buckets (
 minute_utc TEXT NOT NULL, -- UTC 分钟时间桶（格式 YYYY-MM-DDTHH:MM:00Z）
 service TEXT NOT NULL, -- 目标微服务名称
 requests INTEGER NOT NULL DEFAULT 0, -- 总转发请求数
 status_2xx INTEGER NOT NULL DEFAULT 0, -- 2xx/3xx 正常响应数
 status_4xx INTEGER NOT NULL DEFAULT 0, -- 4xx 客户端错误响应数
 status_5xx INTEGER NOT NULL DEFAULT 0, -- 5xx 服务端或上游不可用响应数
 total_latency_ms REAL NOT NULL DEFAULT 0, -- 网关总耗时累加值（毫秒）
 max_latency_ms REAL NOT NULL DEFAULT 0, -- 该分钟内最大单次耗时（毫秒）
 updated_at TEXT NOT NULL, -- UTC 最近汇总刷新时间
 PRIMARY KEY (minute_utc, service)
);

CREATE INDEX idx_gateway_traffic_service_minute ON admin_gateway_traffic_buckets(service, minute_utc);

-- 网关采样的近期 5xx / 上游超时异常诊断记录（脱敏，不含请求体、查询串或凭据）。
CREATE TABLE admin_gateway_error_samples (
 id INTEGER PRIMARY KEY AUTOINCREMENT, -- 异常采样自增主键
 occurred_at TEXT NOT NULL, -- UTC 发生时间
 trace_id TEXT NOT NULL, -- 链路追踪标识
 service TEXT NOT NULL, -- 目标微服务名称
 method TEXT NOT NULL, -- HTTP 请求方法
 route_pattern TEXT NOT NULL, -- 匹配到的路由模板（脱敏路径，不含路径参数明文）
 status INTEGER NOT NULL, -- HTTP 响应状态码
 latency_ms REAL NOT NULL, -- 请求耗时（毫秒）
 reason TEXT NOT NULL -- 归一化错误摘要（如 upstream_unavailable、service_unconfigured、maintenance）
);

CREATE INDEX idx_gateway_error_samples_occurred ON admin_gateway_error_samples(occurred_at DESC);
