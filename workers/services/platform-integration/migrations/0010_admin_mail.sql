-- 平台邮件配置；只存认证加密后的服务密钥，不存验证码或邮件正文。
CREATE TABLE admin_mail_settings (
 id INTEGER PRIMARY KEY CHECK(id=1), -- 全站邮件通道单例
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), -- 显式禁用禁止回退环境变量
 sender TEXT NOT NULL, -- 经管理员配置的发件地址
 encrypted_api_key TEXT, -- AES-GCM v1 密文
 updated_by INTEGER NOT NULL, -- Core 管理员标识
 updated_at TEXT NOT NULL -- UTC 修改时间
);
-- 每次实际发送尝试的运维元数据；ACCEPTED 仅表示服务商已接收，不代表到达收件箱。
CREATE TABLE mail_delivery_log (
 id TEXT PRIMARY KEY, -- 每次发送的随机尝试 ID
 kind TEXT NOT NULL, -- verification 或 reminder
 recipient_hint TEXT NOT NULL, -- 脱敏收件地址
 status TEXT NOT NULL CHECK(status IN ('PENDING','ACCEPTED','FAILED','UNKNOWN')), -- UNKNOWN 表示传输超时等未知结果
 http_status INTEGER, -- 服务商 HTTP 状态，不保存响应正文
 created_at TEXT NOT NULL, -- UTC 开始时间
 completed_at TEXT -- UTC 结果时间
);
CREATE INDEX idx_mail_delivery_created ON mail_delivery_log(created_at DESC,id);
