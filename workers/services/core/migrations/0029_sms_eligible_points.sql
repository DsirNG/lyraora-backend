-- 管理员发放积分批次；用于区分接码可用积分（充值/订阅/管理员发放）与新人注册赠送积分。
CREATE TABLE admin_points_lot (
  event_key TEXT PRIMARY KEY, -- 管理员发放账本键
  user_id INTEGER NOT NULL REFERENCES sys_user(id), -- 所属用户 ID
  original INTEGER NOT NULL CHECK(original > 0), -- 原始发放毫积分
  remaining INTEGER NOT NULL CHECK(remaining >= 0), -- 未消费毫积分
  created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')) -- 发放时间（UTC）
);
CREATE INDEX idx_admin_points_owner ON admin_points_lot(user_id, created_at, event_key);

-- 回填历史上已由管理员发放的积分批次。
INSERT INTO admin_points_lot(event_key, user_id, original, remaining, created_at)
SELECT biz_key, user_id, amount, amount, created_at
FROM points_ledger
WHERE biz_type = 'grant' AND biz_ref LIKE 'admin:%' AND amount > 0
ON CONFLICT(event_key) DO NOTHING;

-- 余额变化与批次分配处于同一插入事务：依次扣减套餐积分、充值永久积分、管理员发放积分，最后动用注册赠送积分。
DROP TRIGGER points_ledger_apply_balance;
CREATE TRIGGER points_ledger_apply_balance AFTER INSERT ON points_ledger BEGIN
  UPDATE admin_points_lot SET remaining = admin_points_lot.remaining - MIN(
    admin_points_lot.remaining,
    MAX(
      0,
      -COALESCE(NEW.balance_delta, CASE WHEN NEW.biz_type IN ('grant','merge-credit') THEN NEW.amount ELSE -NEW.amount END)
      - COALESCE((SELECT SUM(remaining) FROM subscription_points_lot WHERE user_id = NEW.user_id AND julianday(expires_at) > julianday('now')), 0)
      - COALESCE((SELECT SUM(remaining) FROM purchased_points_lot WHERE user_id = NEW.user_id AND remaining > 0), 0)
      - COALESCE(allocation.preceding, 0)
    )
  )
  FROM (
    SELECT event_key, SUM(remaining) OVER(ORDER BY created_at, event_key ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) preceding
    FROM admin_points_lot WHERE user_id = NEW.user_id
  ) allocation
  WHERE admin_points_lot.event_key = allocation.event_key
    AND NEW.biz_type NOT IN ('subscription-expire', 'refund-hold')
    AND COALESCE(NEW.balance_delta, CASE WHEN NEW.biz_type IN ('grant','merge-credit') THEN NEW.amount ELSE -NEW.amount END) < 0;

  UPDATE purchased_points_lot SET remaining = purchased_points_lot.remaining - MIN(
    purchased_points_lot.remaining,
    MAX(
      0,
      -COALESCE(NEW.balance_delta, CASE WHEN NEW.biz_type IN ('grant','merge-credit') THEN NEW.amount ELSE -NEW.amount END)
      - COALESCE((SELECT SUM(remaining) FROM subscription_points_lot WHERE user_id = NEW.user_id AND julianday(expires_at) > julianday('now')), 0)
      - COALESCE(allocation.preceding, 0)
    )
  )
  FROM (
    SELECT event_key, SUM(remaining) OVER(ORDER BY created_at, event_key ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) preceding
    FROM purchased_points_lot WHERE user_id = NEW.user_id
  ) allocation
  WHERE purchased_points_lot.event_key = allocation.event_key
    AND NEW.biz_type NOT IN ('subscription-expire', 'refund-hold')
    AND COALESCE(NEW.balance_delta, CASE WHEN NEW.biz_type IN ('grant','merge-credit') THEN NEW.amount ELSE -NEW.amount END) < 0;

  UPDATE subscription_points_lot SET remaining = subscription_points_lot.remaining - MIN(
    subscription_points_lot.remaining,
    MAX(
      0,
      -COALESCE(NEW.balance_delta, CASE WHEN NEW.biz_type IN ('grant','merge-credit') THEN NEW.amount ELSE -NEW.amount END)
      - COALESCE(allocation.preceding, 0)
    )
  )
  FROM (
    SELECT event_key, SUM(remaining) OVER(ORDER BY expires_at, event_key ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) preceding
    FROM subscription_points_lot WHERE user_id = NEW.user_id AND julianday(expires_at) > julianday('now')
  ) allocation
  WHERE subscription_points_lot.event_key = allocation.event_key
    AND NEW.biz_type NOT IN ('subscription-expire', 'refund-hold')
    AND COALESCE(NEW.balance_delta, CASE WHEN NEW.biz_type IN ('grant','merge-credit') THEN NEW.amount ELSE -NEW.amount END) < 0;

  UPDATE sys_user_points SET balance = NEW.balance_after, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE user_id = NEW.user_id;

  INSERT INTO purchased_points_lot(event_key, user_id, original, remaining)
  SELECT NEW.biz_key, NEW.user_id, NEW.amount, NEW.amount
  WHERE NEW.biz_type = 'points-purchase';

  INSERT INTO admin_points_lot(event_key, user_id, original, remaining)
  SELECT NEW.biz_key, NEW.user_id, NEW.amount, NEW.amount
  WHERE NEW.biz_type = 'grant' AND NEW.biz_ref LIKE 'admin:%' AND NEW.amount > 0;
END;

-- 接码预扣切片支持 kind=0 套餐、kind=1 充值、kind=2 管理员发放，按相反顺序退还。
DROP TRIGGER sms_debit;
CREATE TRIGGER sms_debit AFTER INSERT ON sms_points BEGIN
  INSERT INTO sms_points_slice
  SELECT NEW.charge_key, kind, event_key, ending - remaining, MIN(ending, NEW.amount)
  FROM (
    SELECT *, SUM(remaining) OVER(ORDER BY kind, ordering, event_key) ending FROM (
      SELECT 0 kind, event_key, remaining, expires_at ordering FROM subscription_points_lot
      WHERE user_id = NEW.user_id AND remaining > 0 AND julianday(expires_at) > julianday('now')
      UNION ALL
      SELECT 1 kind, event_key, remaining, created_at ordering FROM purchased_points_lot
      WHERE user_id = NEW.user_id AND remaining > 0
      UNION ALL
      SELECT 2 kind, event_key, remaining, created_at ordering FROM admin_points_lot
      WHERE user_id = NEW.user_id AND remaining > 0
    )
  ) WHERE ending - remaining < NEW.amount;
  INSERT INTO points_ledger(user_id, biz_type, biz_key, amount, balance_after, balance_delta, remark)
  SELECT user_id, 'sms-charge', NEW.charge_key, NEW.amount, balance - NEW.amount, -NEW.amount, '短信接码预扣'
  FROM sys_user_points WHERE user_id = NEW.user_id;
END;

DROP TRIGGER sms_credit;
CREATE TRIGGER sms_credit AFTER UPDATE OF refunded ON sms_points WHEN NEW.refunded > OLD.refunded BEGIN
  INSERT INTO points_ledger(user_id, biz_type, biz_key, biz_ref, amount, balance_after, balance_delta, remark)
  SELECT user_id, 'sms-refund', NEW.charge_key || ':' || NEW.refunded, NEW.charge_key, credit, balance + credit, credit, '短信接码退回'
  FROM sys_user_points CROSS JOIN (
    SELECT NEW.refunded - OLD.refunded - COALESCE(SUM(MAX(0, MIN(hi, NEW.amount - OLD.refunded) - MAX(lo, NEW.amount - NEW.refunded))), 0) credit
    FROM sms_points_slice s JOIN subscription_points_lot l ON l.event_key = s.event_key
    WHERE charge_key = NEW.charge_key AND kind = 0 AND julianday(l.expires_at) <= julianday('now')
  ) WHERE user_id = NEW.user_id AND credit > 0;
  UPDATE subscription_points_lot SET remaining = remaining + MAX(0, MIN(hi, NEW.amount - OLD.refunded) - MAX(lo, NEW.amount - NEW.refunded))
  FROM sms_points_slice s WHERE s.charge_key = NEW.charge_key AND s.kind = 0 AND subscription_points_lot.event_key = s.event_key
  AND user_id = NEW.user_id AND julianday(expires_at) > julianday('now');
  UPDATE purchased_points_lot SET remaining = remaining + MAX(0, MIN(hi, NEW.amount - OLD.refunded) - MAX(lo, NEW.amount - NEW.refunded))
  FROM sms_points_slice s WHERE s.charge_key = NEW.charge_key AND s.kind = 1 AND purchased_points_lot.event_key = s.event_key
  AND user_id = NEW.user_id;
  UPDATE admin_points_lot SET remaining = remaining + MAX(0, MIN(hi, NEW.amount - OLD.refunded) - MAX(lo, NEW.amount - NEW.refunded))
  FROM sms_points_slice s WHERE s.charge_key = NEW.charge_key AND s.kind = 2 AND admin_points_lot.event_key = s.event_key
  AND user_id = NEW.user_id;
END;

-- 接码可用余额视图：仅统计未过期订阅套餐、充值购买和管理员发放积分，排除新人注册赠送积分。
CREATE VIEW sms_available_points AS
SELECT
  a.user_id,
  MIN(
    a.balance,
    a.subscription_balance
      + COALESCE((SELECT SUM(remaining) FROM purchased_points_lot WHERE user_id = a.user_id AND remaining > 0), 0)
      + COALESCE((SELECT SUM(remaining) FROM admin_points_lot WHERE user_id = a.user_id AND remaining > 0), 0)
  ) AS sms_balance
FROM available_points a;
