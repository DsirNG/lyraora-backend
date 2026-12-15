-- 管理端按 UTC 时间窗口读取运营记录；各索引只覆盖所属服务的数据。
CREATE INDEX idx_sys_user_admin_created ON sys_user(created_at);
CREATE INDEX idx_points_ledger_admin_created ON points_ledger(created_at);
