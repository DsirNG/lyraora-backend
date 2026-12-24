-- 接码预扣及累计已退毫积分。每次增量退款均在同一事务写入账户流水。
CREATE TABLE sms_points (
 charge_key TEXT PRIMARY KEY, -- 接码请求唯一键
 user_id INTEGER NOT NULL, -- 账户
 amount INTEGER NOT NULL CHECK(amount>0), -- 预扣毫积分
 refunded INTEGER NOT NULL DEFAULT 0 CHECK(refunded BETWEEN 0 AND amount) -- 累计退还额度
);
-- 保留原消费顺序，按相反顺序退差价，避免套餐积分变为永久积分。
CREATE TABLE sms_points_slice (
 charge_key TEXT NOT NULL REFERENCES sms_points(charge_key), -- 预扣键
 kind INTEGER NOT NULL, -- 0 套餐、1 购买
 event_key TEXT NOT NULL, -- 权益批次
 lo INTEGER NOT NULL, -- 消费区间起点
 hi INTEGER NOT NULL, -- 消费区间终点
 PRIMARY KEY(charge_key,kind,event_key)
);
CREATE TRIGGER sms_debit AFTER INSERT ON sms_points BEGIN
 INSERT INTO sms_points_slice
 SELECT NEW.charge_key,kind,event_key,ending-remaining,MIN(ending,NEW.amount)
 FROM (
   SELECT *,SUM(remaining) OVER(ORDER BY kind,ordering,event_key) ending FROM (
     SELECT 0 kind,event_key,remaining,expires_at ordering FROM subscription_points_lot
      WHERE user_id=NEW.user_id AND remaining>0 AND julianday(expires_at)>julianday('now')
     UNION ALL
     SELECT 1,event_key,remaining,created_at FROM purchased_points_lot WHERE user_id=NEW.user_id AND remaining>0
   )
 ) WHERE ending-remaining<NEW.amount;
 INSERT INTO points_ledger(user_id,biz_type,biz_key,amount,balance_after,balance_delta,remark)
 SELECT user_id,'sms-charge',NEW.charge_key,NEW.amount,balance-NEW.amount,-NEW.amount,'短信接码预扣'
 FROM sys_user_points WHERE user_id=NEW.user_id;
END;

-- 已过期的套餐部分不重新发放，实际退回额度只包含仍有效的批次和永久余额。
CREATE TRIGGER sms_credit AFTER UPDATE OF refunded ON sms_points WHEN NEW.refunded>OLD.refunded BEGIN
 INSERT INTO points_ledger(user_id,biz_type,biz_key,biz_ref,amount,balance_after,balance_delta,remark)
 SELECT user_id,'sms-refund',NEW.charge_key||':'||NEW.refunded,NEW.charge_key,credit,balance+credit,credit,'短信接码退回'
 FROM sys_user_points CROSS JOIN (
   SELECT NEW.refunded-OLD.refunded-COALESCE(SUM(MAX(0,MIN(hi,NEW.amount-OLD.refunded)-MAX(lo,NEW.amount-NEW.refunded))),0) credit
   FROM sms_points_slice s JOIN subscription_points_lot l ON l.event_key=s.event_key
   WHERE charge_key=NEW.charge_key AND kind=0 AND julianday(l.expires_at)<=julianday('now')
 ) WHERE user_id=NEW.user_id AND credit>0;
 UPDATE subscription_points_lot SET remaining=remaining+MAX(0,MIN(hi,NEW.amount-OLD.refunded)-MAX(lo,NEW.amount-NEW.refunded))
 FROM sms_points_slice s WHERE s.charge_key=NEW.charge_key AND s.kind=0 AND subscription_points_lot.event_key=s.event_key
 AND user_id=NEW.user_id AND julianday(expires_at)>julianday('now');
 UPDATE purchased_points_lot SET remaining=remaining+MAX(0,MIN(hi,NEW.amount-OLD.refunded)-MAX(lo,NEW.amount-NEW.refunded))
 FROM sms_points_slice s WHERE s.charge_key=NEW.charge_key AND s.kind=1 AND purchased_points_lot.event_key=s.event_key
 AND user_id=NEW.user_id;
END;

-- 防止已关闭请求的延迟预扣抵达后再次扣款。
CREATE TABLE sms_points_void (
 charge_key TEXT PRIMARY KEY, -- 请求流水键
 user_id INTEGER NOT NULL, -- 账户
 amount INTEGER NOT NULL -- 原预扣额度
);
