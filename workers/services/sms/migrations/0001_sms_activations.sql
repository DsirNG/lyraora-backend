-- 短信接码服务：本服务独立持有的激活账本，只存归属、号码掩码与状态，不保存第三方平台凭据。
CREATE TABLE sms_activation (
  id TEXT PRIMARY KEY, -- HeroSMS 激活 ID
  user_id INTEGER NOT NULL, -- 下单用户，跨服务不设外键
  service TEXT NOT NULL, -- 目标服务码，如 tg
  country INTEGER NOT NULL, -- 国家 ID
  phone TEXT NOT NULL DEFAULT '', -- 供应商返回的号码（通常已部分掩码）
  operator TEXT NOT NULL DEFAULT '',
  price REAL NOT NULL DEFAULT 0, -- 下单价格
  currency INTEGER NOT NULL DEFAULT 840, -- 币种数字代码，840 为 USD
  verification_type TEXT NOT NULL DEFAULT 'sms', -- sms / call / voice
  subtype INTEGER NOT NULL DEFAULT 1, -- 1 激活，2 租用
  duration_hours INTEGER, -- 租用或续租时长（小时）
  status INTEGER NOT NULL DEFAULT 4, -- 供应商激活状态码
  provider_status TEXT NOT NULL DEFAULT '', -- 供应商原始状态文本
  sms_code TEXT NOT NULL DEFAULT '', -- 最近一次收到的验证码
  sms_text TEXT NOT NULL DEFAULT '', -- 最近一次收到的短信原文
  otp_received_at TEXT, -- 最近收码时间（ISO 8601）
  can_get_another_sms INTEGER NOT NULL DEFAULT 0,
  activation_time TEXT, -- 供应商返回的激活时间
  expires_at TEXT, -- 供应商返回的过期时间
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_sms_activation_user_created ON sms_activation (user_id, created_at DESC);
CREATE INDEX idx_sms_activation_status ON sms_activation (status);

-- 本服务独立持有的管理端运行配置；全部值使用服务专属密钥加密。
CREATE TABLE admin_runtime_settings (
 id INTEGER PRIMARY KEY CHECK(id=1), -- 单例配置记录
 revision INTEGER NOT NULL CHECK(revision>0), -- 乐观锁版本号
 encrypted_values TEXT NOT NULL, -- AES-GCM 加密的配置值；不含根密钥
 updated_at TEXT NOT NULL, -- UTC 修改时间
 updated_by INTEGER NOT NULL, -- 管理员账号标识，跨服务不设外键
 changed_keys TEXT NOT NULL -- 本次修改的配置字段名，不记录字段值
);

-- 只保留操作元数据，禁止将凭据写入审计。
CREATE TABLE admin_runtime_settings_audit (
 revision INTEGER PRIMARY KEY, -- 对应成功保存的配置版本
 updated_at TEXT NOT NULL, -- UTC 修改时间
 updated_by INTEGER NOT NULL, -- 操作管理员账号标识
 changed_keys TEXT NOT NULL -- 修改的配置字段名 JSON
);

CREATE TRIGGER admin_runtime_settings_insert_audit AFTER INSERT ON admin_runtime_settings BEGIN
 INSERT INTO admin_runtime_settings_audit VALUES(NEW.revision, NEW.updated_at, NEW.updated_by, NEW.changed_keys);
END;

CREATE TRIGGER admin_runtime_settings_update_audit AFTER UPDATE ON admin_runtime_settings BEGIN
 INSERT INTO admin_runtime_settings_audit VALUES(NEW.revision, NEW.updated_at, NEW.updated_by, NEW.changed_keys);
END;

-- 本服务接收并本地加密保存的全局共享运行配置快照；仅由内部管理同步写入。
CREATE TABLE admin_shared_runtime_settings (
 id INTEGER PRIMARY KEY CHECK(id=1), -- 单例全局共享快照记录
 shared_revision INTEGER NOT NULL CHECK(shared_revision>=0), -- 来自控制面的全局共享版本号
 encrypted_values TEXT NOT NULL, -- 使用本服务运行时密钥 AES-GCM 加密的共享配置键值
 synced_at TEXT NOT NULL -- UTC 同步写入时间
);
