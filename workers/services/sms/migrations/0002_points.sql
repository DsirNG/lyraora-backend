-- 付费请求与 Core 积分流水一一对应。
CREATE TABLE sms_charge (
 key TEXT PRIMARY KEY, -- Core 流水键
 user_id INTEGER NOT NULL, -- 用户
 request_id TEXT NOT NULL, -- 客户端幂等键
 operation TEXT NOT NULL, -- 操作类型及服务、国家或关联订单，供对账
 fingerprint TEXT NOT NULL, -- 规范化参数摘要
 amount INTEGER NOT NULL CHECK(amount>0), -- 预扣毫积分
 target INTEGER NOT NULL DEFAULT 0 CHECK(target BETWEEN 0 AND amount), -- 累计应退
 sent INTEGER NOT NULL DEFAULT 0, -- Core 已确认退款
 state TEXT NOT NULL DEFAULT 'NEW', -- NEW/CALLING/DONE/FAILED
 created_at TEXT DEFAULT CURRENT_TIMESTAMP, -- 对账时间
 UNIQUE(user_id,request_id)
);
CREATE INDEX sms_charge_pending ON sms_charge(user_id) WHERE target>sent;
ALTER TABLE sms_activation ADD COLUMN charge_key TEXT REFERENCES sms_charge(key); -- 原始预扣
ALTER TABLE sms_activation ADD COLUMN renewal_key TEXT REFERENCES sms_charge(key); -- 最近一次重新激活预扣
ALTER TABLE sms_activation ADD COLUMN cost_milli INTEGER; -- 单号成交毫积分
ALTER TABLE sms_activation ADD COLUMN credited INTEGER DEFAULT 0; -- 是否已安排退款
CREATE INDEX sms_activation_charge ON sms_activation(charge_key);
-- 已收到验证码的订单不自动退款。退款任务与确认取消原子写入。
CREATE TRIGGER sms_cancel_credit AFTER UPDATE OF status ON sms_activation
WHEN NEW.status=8 AND COALESCE(NEW.renewal_key,NEW.charge_key) IS NOT NULL AND NEW.credited=0 AND NEW.otp_received_at IS NULL AND NEW.sms_code=''
BEGIN
 UPDATE sms_charge SET target=target+NEW.cost_milli WHERE key=COALESCE(NEW.renewal_key,NEW.charge_key) AND user_id=NEW.user_id;
 UPDATE sms_activation SET credited=1 WHERE id=NEW.id;
END;

CREATE INDEX sms_charge_unclaimed ON sms_charge(created_at) WHERE state='NEW';
ALTER TABLE sms_activation ADD COLUMN next_check TEXT; -- 下次核对有效订单的时间
CREATE INDEX sms_activation_next ON sms_activation(next_check) WHERE COALESCE(renewal_key,charge_key) IS NOT NULL AND status NOT IN (6,8,10);
