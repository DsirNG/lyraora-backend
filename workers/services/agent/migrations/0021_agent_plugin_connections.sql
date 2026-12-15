-- 插件第三方账号连接：保存用户通过 OAuth 授权的 GitHub、Google 等账号令牌（加密）。
-- 由 Agent 服务独立持有，按 user_id 隔离；令牌只在服务端解密使用，绝不返回前端或写入日志。
CREATE TABLE IF NOT EXISTS agent_plugin_connection (
  -- 连接记录主键。
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- 归属用户标识，仅作逻辑归属键，不建立跨服务外键。
  user_id INTEGER NOT NULL,
  -- 插件目录中的稳定标识，如 github、gmail。
  plugin_key TEXT NOT NULL,
  -- OAuth 提供方：github、google。
  provider TEXT NOT NULL CHECK (provider IN ('github', 'google')),
  -- 提供方返回的账号展示名（GitHub 登录名或 Google 邮箱），仅用于界面展示。
  external_account TEXT,
  -- 已被提供方授予的权限范围，空格分隔；用于判断后续改授权是否需要重新跳转授权。
  granted_scopes TEXT NOT NULL DEFAULT '',
  -- AES-GCM 加密后的访问令牌，格式为 base64(iv).base64(密文)。
  access_token_encrypted TEXT NOT NULL,
  -- AES-GCM 加密后的刷新令牌；提供方不下发时为空（如 GitHub OAuth App）。
  refresh_token_encrypted TEXT,
  -- 访问令牌过期时间，UTC ISO 8601；为空表示提供方令牌不过期。
  access_token_expires_at TEXT,
  -- 连接状态：CONNECTED 可用；REVOKED 令牌被撤销或刷新失败，需要用户重新连接。
  status TEXT NOT NULL DEFAULT 'CONNECTED' CHECK (status IN ('CONNECTED', 'REVOKED')),
  -- 首次连接时间，UTC ISO 8601。
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- 最近一次重新授权、刷新令牌或状态变化的时间，UTC ISO 8601。
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (user_id, plugin_key)
);

CREATE INDEX IF NOT EXISTS idx_agent_plugin_connection_user
  ON agent_plugin_connection (user_id, status);

-- 插件 OAuth 授权state：一次性、短时有效，防止 CSRF 与重放，并在无登录头的浏览器回调中恢复发起用户。
CREATE TABLE IF NOT EXISTS agent_plugin_oauth_state (
  -- state 的 SHA-256 十六进制摘要；数据库不保存明文 state。
  state_hash TEXT PRIMARY KEY,
  -- 发起授权的用户标识。
  user_id INTEGER NOT NULL,
  -- 正在连接的插件标识。
  plugin_key TEXT NOT NULL,
  -- 用户在授权页勾选的能力标识 JSON 数组，授权成功后才会写入安装记录。
  capabilities_json TEXT NOT NULL,
  -- AES-GCM 加密后的 PKCE code_verifier。
  code_verifier_encrypted TEXT NOT NULL,
  -- 过期时间，UTC ISO 8601；过期后回调一律拒绝。
  expires_at TEXT NOT NULL,
  -- 是否已被消费：0 未使用，1 已使用；保证同一 state 只能完成一次回调。
  used INTEGER NOT NULL DEFAULT 0 CHECK (used IN (0, 1)),
  -- 创建时间，UTC ISO 8601。
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_agent_plugin_oauth_state_expires
  ON agent_plugin_oauth_state (expires_at);
