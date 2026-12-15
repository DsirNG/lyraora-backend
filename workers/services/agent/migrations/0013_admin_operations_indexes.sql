-- 管理端按 UTC 时间窗口读取运营记录；各索引只覆盖所属服务的数据。
CREATE INDEX idx_agent_message_admin_created ON agent_message(created_at,role,conversation_id);
CREATE INDEX idx_agent_tool_invocation_admin_created ON agent_tool_invocation(created_at);
