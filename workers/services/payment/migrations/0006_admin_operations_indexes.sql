-- 管理端按 UTC 时间窗口读取运营记录；各索引只覆盖所属服务的数据。
CREATE INDEX idx_virtual_pay_order_admin_created ON virtual_pay_order(created_at);
CREATE INDEX idx_alipay_web_order_admin_created ON alipay_web_order(created_at);
