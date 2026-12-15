-- 用户双因素认证（TOTP）令牌库；种子密钥经 AES-GCM 绑定用户与记录 AAD 加密存储，禁止落明文。
CREATE TABLE user_authenticator_account (
  id TEXT PRIMARY KEY, -- 随机令牌记录 ID（十六进制标识），同时参与加密 AAD 绑定。
  user_id INTEGER NOT NULL, -- 归属用户 ID（逻辑关联 sys_user.id），所有读写严格按当前登录用户隔离。
  issuer TEXT NOT NULL DEFAULT '', -- 服务提供商名称（如 Google、GitHub、AWS），用于分组与标准二维码展示。
  account_name TEXT NOT NULL, -- 账号标识或备注名（如邮箱、用户名）。
  encrypted_secret TEXT NOT NULL, -- AES-GCM 加密后的 Base32 种子密钥密文（含版本前缀与随机 IV）。
  secret_fingerprint TEXT NOT NULL, -- 用户维度 HMAC-SHA256 指纹，用于批量导入去重且不暴露明文密钥。
  algorithm TEXT NOT NULL DEFAULT 'SHA1' CHECK(algorithm IN ('SHA1','SHA256','SHA512')), -- TOTP 摘要算法，默认 SHA1。
  digits INTEGER NOT NULL DEFAULT 6 CHECK(digits IN (6,7,8)), -- 动态口令位数，默认 6 位。
  period INTEGER NOT NULL DEFAULT 30 CHECK(period >= 10 AND period <= 120), -- 口令刷新周期（秒），默认 30 秒。
  sort_order INTEGER NOT NULL DEFAULT 0, -- 用户自定义排序权重，数值越小越靠前。
  is_pinned INTEGER NOT NULL DEFAULT 0 CHECK(is_pinned IN (0,1)), -- 是否置顶：1 置顶，0 普通。
  created_at INTEGER NOT NULL, -- 创建时间（UTC 毫秒时间戳）。
  updated_at INTEGER NOT NULL -- 最后更新时间（UTC 毫秒时间戳）。
);
CREATE INDEX idx_user_authenticator_user_sort
  ON user_authenticator_account(user_id, is_pinned DESC, sort_order ASC, created_at DESC);
CREATE UNIQUE INDEX uq_user_authenticator_fingerprint
  ON user_authenticator_account(user_id, secret_fingerprint);
