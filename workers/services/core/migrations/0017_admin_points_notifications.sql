-- 管理员积分调整通知发件箱：与账本同事务写入，跨服务失败可以重试。
CREATE TABLE admin_points_notification (
 ledger_id INTEGER PRIMARY KEY REFERENCES points_ledger(id), -- 唯一账本事件
 delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1)), -- 通知服务已持久化
 created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')) -- UTC 创建时间
);
CREATE INDEX idx_admin_points_notification_pending ON admin_points_notification(delivered,ledger_id);
CREATE TRIGGER admin_points_notification_enqueue AFTER INSERT ON points_ledger
WHEN NEW.biz_ref LIKE 'admin:%' AND NEW.biz_type IN ('grant','admin-deduct')
BEGIN INSERT INTO admin_points_notification(ledger_id) VALUES(NEW.id); END;
