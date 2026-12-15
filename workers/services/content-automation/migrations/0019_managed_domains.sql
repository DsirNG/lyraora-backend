-- 管理员共享域名台账；日期按 Asia/Shanghai 日历记录，开放日 09:00 转换为 UTC 调度。
CREATE TABLE managed_domain (
  id TEXT PRIMARY KEY, -- 域名记录 UUID
  name TEXT NOT NULL UNIQUE, -- 小写 ASCII 域名，唯一去重
  registrar TEXT NOT NULL, -- 注册商名称
  expires_on TEXT NOT NULL, -- 到期日期 YYYY-MM-DD
  renewal_on TEXT NOT NULL, -- 免费或付费续期开放日期 YYYY-MM-DD
  recipient TEXT NOT NULL, -- 管理员指定的提醒邮箱
  renewal_url TEXT NOT NULL, -- HTTPS 续期控制台入口
  notes TEXT NOT NULL, -- 续期规则及备注
  enabled INTEGER NOT NULL, -- 1 启用提醒，0 暂停
  revision INTEGER NOT NULL DEFAULT 1, -- 乐观锁版本；保存后重建本轮提醒
  status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING 待发送/SENDING 投递中/SENT 已发送/FAILED 重试耗尽
  attempts INTEGER NOT NULL DEFAULT 0, -- 当前周期投递次数，上限 3
  next_attempt_at TEXT NOT NULL, -- 下一次发送或重试的 UTC 时间
  sent_at TEXT, -- 最近投递成功的 UTC 时间
  lease TEXT, -- 当前投递独占令牌
  lease_until TEXT, -- 崩溃后允许重新认领的 UTC 时间
  updated_at TEXT NOT NULL -- 最近修改 UTC 时间
);
CREATE INDEX idx_managed_domain_due ON managed_domain(enabled,status,next_attempt_at,lease_until);
