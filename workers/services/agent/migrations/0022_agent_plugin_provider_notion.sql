-- 插件第三方账号连接支持 Notion：provider 取值扩展为 github、google、notion。
-- SQLite 无法修改既有 CHECK 约束，按「建新表 → 搬数据 → 换名」重建，保留唯一约束与索引。
CREATE TABLE agent_plugin_connection_next (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  plugin_key TEXT NOT NULL,
  -- OAuth 提供方：github、google、notion。
  provider TEXT NOT NULL CHECK (provider IN ('github', 'google', 'notion')),
  external_account TEXT,
  granted_scopes TEXT NOT NULL DEFAULT '',
  access_token_encrypted TEXT NOT NULL,
  refresh_token_encrypted TEXT,
  access_token_expires_at TEXT,
  status TEXT NOT NULL DEFAULT 'CONNECTED' CHECK (status IN ('CONNECTED', 'REVOKED')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (user_id, plugin_key)
);

INSERT INTO agent_plugin_connection_next (
  id, user_id, plugin_key, provider, external_account, granted_scopes,
  access_token_encrypted, refresh_token_encrypted, access_token_expires_at,
  status, created_at, updated_at
)
SELECT
  id, user_id, plugin_key, provider, external_account, granted_scopes,
  access_token_encrypted, refresh_token_encrypted, access_token_expires_at,
  status, created_at, updated_at
FROM agent_plugin_connection;

DROP TABLE agent_plugin_connection;
ALTER TABLE agent_plugin_connection_next RENAME TO agent_plugin_connection;

CREATE INDEX IF NOT EXISTS idx_agent_plugin_connection_user
  ON agent_plugin_connection (user_id, status);
