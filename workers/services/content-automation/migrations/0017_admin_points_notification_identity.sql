-- Core 账本事件按用户幂等保存；发送确认丢失时不重复通知。
CREATE UNIQUE INDEX idx_notification_admin_points_event
ON blog_notification(user_id,resource_type,resource_id)
WHERE resource_type='admin-points' AND resource_id IS NOT NULL;
