-- 手机身份只保存带服务端密钥的摘要；不保存完整手机号或短信验证码。
ALTER TABLE sys_user ADD COLUMN phone_hash TEXT;
CREATE UNIQUE INDEX uq_sys_user_phone_hash ON sys_user(phone_hash) WHERE phone_hash IS NOT NULL;
-- 短信认证挑战；发送和校验通过条件更新跨实例互斥。
CREATE TABLE auth_sms_challenge (
  phone_hash TEXT PRIMARY KEY, -- 手机号 HMAC 摘要。
  id TEXT NOT NULL UNIQUE, -- 随机挑战 ID，同时作为供应商 OutId。
  expires_at INTEGER NOT NULL, -- UTC 毫秒过期时间。
  next_send_at INTEGER NOT NULL, -- UTC 毫秒下次允许发送时间。
  attempts INTEGER NOT NULL DEFAULT 0, -- 校验次数，上限五次。
  state TEXT NOT NULL CHECK(state IN ('sending','sent','checking')) -- 当前处理状态。
);
CREATE INDEX idx_auth_sms_expiry ON auth_sms_challenge(expires_at);
-- 持久化短信费用预算；供应商失败也消耗预算，防止重试滥发。
CREATE TABLE auth_sms_limit (
  key TEXT PRIMARY KEY, -- 作用域摘要、窗口长度及窗口编号。
  count INTEGER NOT NULL, -- 当前窗口累计请求数。
  expires_at INTEGER NOT NULL -- UTC 毫秒窗口结束时间。
);
CREATE INDEX idx_auth_sms_limit_expiry ON auth_sms_limit(expires_at);
