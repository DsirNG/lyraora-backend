-- 项目会话创建请求标识，用于原子建会话和绑定、断线重试去重。
ALTER TABLE agent_conversation ADD COLUMN project_create_key TEXT;
CREATE UNIQUE INDEX idx_project_create_key ON agent_conversation(user_id, project_create_key) WHERE project_create_key IS NOT NULL;
-- 项目成员和正文回查按会话定位，不拷贝历史消息。
CREATE INDEX idx_agent_project_members ON agent_project_binding(project_id,conversation_id);
CREATE INDEX idx_project_history ON agent_message(conversation_id,id DESC) WHERE kind IN ('message','answer');
