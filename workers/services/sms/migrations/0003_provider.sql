-- 记录每笔激活所属的上游供应商；存量订单默认 HeroSMS。
ALTER TABLE sms_activation ADD COLUMN provider TEXT NOT NULL DEFAULT 'herosms';
CREATE INDEX sms_activation_user_provider ON sms_activation(user_id, provider, created_at);
