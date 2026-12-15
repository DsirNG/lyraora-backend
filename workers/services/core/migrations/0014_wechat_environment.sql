-- 微信凭据：扫码目标环境；开发版 develop、体验版 trial、正式版 release，默认体验版。
ALTER TABLE wechat_credential ADD COLUMN env_version TEXT NOT NULL DEFAULT 'trial'
  CHECK (env_version IN ('develop', 'trial', 'release'));
