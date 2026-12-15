-- 用户级智能体偏好配置；由 Agent 服务独立持有，按 user_id 隔离。
CREATE TABLE IF NOT EXISTS agent_user_preferences (
  -- 归属用户标识，仅作逻辑归属键，不建立跨服务外键。
  user_id INTEGER PRIMARY KEY,
  -- 用户是否在小程序端开启智能体对话：0 关闭（默认），1 开启；受管理端总开关约束。
  miniapp_chat_enabled INTEGER NOT NULL DEFAULT 0 CHECK (miniapp_chat_enabled IN (0, 1)),
  -- 最后修改时间，UTC ISO 8601。
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
