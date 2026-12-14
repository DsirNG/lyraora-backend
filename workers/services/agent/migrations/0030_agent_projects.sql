-- 用户私有项目，同名创建幂等。
CREATE TABLE agent_project (
  id INTEGER PRIMARY KEY, -- 项目编号
  user_id INTEGER NOT NULL, -- 所有者
  name TEXT NOT NULL COLLATE NOCASE, -- 项目名称
  UNIQUE(user_id,name)
);
-- 同一会话只绑定一个项目，避免上下文混用。
CREATE TABLE agent_project_binding (
  conversation_id INTEGER PRIMARY KEY REFERENCES agent_conversation(id) ON DELETE CASCADE, -- 来源会话
  project_id INTEGER NOT NULL REFERENCES agent_project(id) -- 所属项目
);
-- 文档只追加版本，最大版本号即当前内容。
CREATE TABLE agent_project_revision (
  id INTEGER PRIMARY KEY, -- 修订顺序
  project_id INTEGER NOT NULL REFERENCES agent_project(id), -- 项目编号
  path TEXT NOT NULL, -- 文档路径
  version INTEGER NOT NULL CHECK(version>0), -- 文档版本
  state TEXT NOT NULL CHECK(state IN ('proposal','confirmed','locked')), -- 提案、确认或锁定
  content TEXT NOT NULL, -- 短文本资料
  source_conversation INTEGER NOT NULL, -- 写入会话
  source_turn INTEGER NOT NULL, -- 写入轮次
  request_key TEXT NOT NULL, -- 调用幂等键
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, -- 修订时间
  UNIQUE(project_id,path,version), UNIQUE(project_id,source_conversation,source_turn,request_key)
);
