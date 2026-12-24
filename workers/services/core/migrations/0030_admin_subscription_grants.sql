-- 管理员手动开通订阅资格记录（仅更新用户订阅等级与到期时间，不发放套餐积分）。
CREATE TABLE admin_subscription_grant (
  biz_key TEXT PRIMARY KEY, -- 幂等键 admin:<operatorId>:<requestId>
  operator_id INTEGER NOT NULL, -- 操作管理员 ID
  user_id INTEGER NOT NULL REFERENCES sys_user(id), -- 目标用户 ID
  tier TEXT NOT NULL CHECK (tier IN ('PLUS', 'PRO', 'ULTRA')), -- 开通的订阅等级
  duration_days INTEGER NOT NULL CHECK (duration_days BETWEEN 1 AND 3660), -- 开通天数
  reason TEXT NOT NULL, -- 开通原因备注
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) -- 操作时间（UTC）
);
CREATE INDEX idx_admin_sub_grant_user ON admin_subscription_grant(user_id, created_at DESC);

CREATE TRIGGER trg_admin_subscription_grant_apply
AFTER INSERT ON admin_subscription_grant
BEGIN
  UPDATE sys_user
     SET tier = CASE
           WHEN tier_expires_at IS NOT NULL AND julianday(tier_expires_at) > julianday('now')
             AND CASE COALESCE(tier, 'FREE')
                   WHEN 'FREE' THEN 0 WHEN 'PLUS' THEN 1 WHEN 'PRO' THEN 2 WHEN 'ULTRA' THEN 3 ELSE 0 END
                 > CASE NEW.tier
                     WHEN 'FREE' THEN 0 WHEN 'PLUS' THEN 1 WHEN 'PRO' THEN 2 WHEN 'ULTRA' THEN 3 ELSE 0 END
           THEN COALESCE(tier, 'FREE')
           ELSE NEW.tier
         END,
         tier_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', datetime(
           CASE
             WHEN tier_expires_at IS NOT NULL AND julianday(tier_expires_at) > julianday('now')
               THEN tier_expires_at
             ELSE 'now'
           END,
           printf('+%d days', NEW.duration_days)
         )),
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
   WHERE id = NEW.user_id;
END;
