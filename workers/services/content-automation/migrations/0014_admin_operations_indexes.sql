-- 管理端按 UTC 时间窗口读取运营记录；各索引只覆盖所属服务的数据。
CREATE INDEX idx_blog_publish_record_admin_created ON blog_publish_record(created_at);
CREATE INDEX idx_blog_agent_task_admin_created ON blog_agent_task(created_at);
CREATE INDEX idx_email_reminder_task_admin_created ON email_reminder_task(created_at);
