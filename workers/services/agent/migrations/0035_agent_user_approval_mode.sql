-- 用户级 Agent 工具审批偏好（ask=每次询问，smart=智能批准仅高风险询问，full_access=完全访问自动放行）
ALTER TABLE agent_user_preferences ADD COLUMN approval_mode TEXT NOT NULL DEFAULT 'ask';
