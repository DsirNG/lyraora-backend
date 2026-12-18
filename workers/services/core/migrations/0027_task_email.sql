-- 用户的 MCP 任务通知偏好。未配置时不发送任务邮件。
CREATE TABLE IF NOT EXISTS task_email_preferences (
  user_id INTEGER PRIMARY KEY, -- 当前账号编号
  custom_email TEXT, -- 已验证的自定义邮箱，空值表示跟随账号邮箱
  completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0,1)), -- 完成通知开关
  failed INTEGER NOT NULL DEFAULT 0 CHECK (failed IN (0,1)) -- 失败通知开关
);
