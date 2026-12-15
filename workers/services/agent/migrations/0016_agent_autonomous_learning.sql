-- 扩展智能体长期记忆（新增 LESSON 纠偏经验类型与同义检索标签）及技能来源追踪。
CREATE TABLE agent_memory_v2 (
  -- 记忆主键。
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- 所属用户 ID；引用 Core 用户标识，不跨 D1 建外键。
  user_id INTEGER NOT NULL,
  -- 用户维度下稳定的 kebab-case 记忆标识。
  memory_key TEXT NOT NULL,
  -- 记忆类别：PROFILE 画像、PREFERENCE 偏好、LESSON 纠偏经验、FACT 事实、PROJECT 项目上下文。
  kind TEXT NOT NULL DEFAULT 'FACT'
    CHECK (kind IN ('PROFILE', 'PREFERENCE', 'FACT', 'PROJECT', 'LESSON')),
  -- 记忆正文。
  content TEXT NOT NULL,
  -- 空格分隔的同义词与场景检索标签，用于提升 FACT/PROJECT 跨表述召回率。
  tags TEXT NOT NULL DEFAULT '',
  -- 产生该记忆的来源会话 ID。
  source_conversation_id INTEGER,
  -- 被召回命中的累计次数。
  hit_count INTEGER NOT NULL DEFAULT 0,
  -- 最近一次被召回的 UTC 时间。
  last_used_at TEXT,
  -- 记忆创建 UTC 时间。
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- 记忆最后更新 UTC 时间。
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(user_id, memory_key)
);

INSERT INTO agent_memory_v2 (
  id, user_id, memory_key, kind, content, tags, source_conversation_id,
  hit_count, last_used_at, created_at, updated_at
)
SELECT
  id, user_id, memory_key, kind, content, '', source_conversation_id,
  hit_count, last_used_at, created_at, updated_at
FROM agent_memory;

DROP TABLE agent_memory;
ALTER TABLE agent_memory_v2 RENAME TO agent_memory;

CREATE INDEX idx_agent_memory_user_updated
  ON agent_memory(user_id, updated_at DESC, id DESC);
CREATE INDEX idx_agent_memory_user_hits
  ON agent_memory(user_id, hit_count ASC, updated_at ASC, id ASC);

-- 技能来源：USER 为用户手动创建，AUTO 为对话后智能体自动沉淀的工作流技能。
ALTER TABLE agent_skill ADD COLUMN source TEXT NOT NULL DEFAULT 'USER'
  CHECK (source IN ('USER', 'AUTO'));
-- 自动沉淀技能关联的来源会话 ID；手动创建时为空。
ALTER TABLE agent_skill ADD COLUMN source_conversation_id INTEGER;
