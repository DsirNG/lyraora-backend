-- 管理员共享域名商账号目录；密码仅存储带版本的 AES-GCM 密文。
CREATE TABLE domain_provider (
  id TEXT PRIMARY KEY, -- 域名商账号记录 UUID，同一域名商可登记多个不同账号
  name TEXT NOT NULL, -- 域名商显示名称
  console_url TEXT NOT NULL, -- HTTPS 控制台地址，不携带账号密码
  account TEXT NOT NULL, -- 登录账号或邮箱，不包含登录密码
  encrypted_password TEXT, -- 可选密码 AES-GCM 密文，AAD 绑定记录 ID
  default_recipient TEXT NOT NULL DEFAULT '', -- 新建域名时默认填入的通知邮箱，可为空
  revision INTEGER NOT NULL DEFAULT 1, -- 乐观锁版本
  updated_at TEXT NOT NULL, -- 最近修改 UTC 时间
  UNIQUE(name,account)
);
ALTER TABLE managed_domain ADD COLUMN provider_id TEXT REFERENCES domain_provider(id); -- 所属域名商账号，旧记录允许为空
CREATE INDEX idx_managed_domain_provider ON managed_domain(provider_id);
-- 仅审计显式读取密码的管理员 ID 和记录 ID，不记录密码、账号或密文。
CREATE TABLE domain_provider_credential_audit (
  id TEXT PRIMARY KEY, -- 读取事件 UUID
  provider_id TEXT NOT NULL, -- 被读取的域名商账号记录 ID
  actor_id INTEGER NOT NULL, -- 已鉴权管理员 ID
  created_at TEXT NOT NULL -- 读取发生的 UTC 时间
);
CREATE INDEX idx_domain_credential_audit_created ON domain_provider_credential_audit(created_at);
