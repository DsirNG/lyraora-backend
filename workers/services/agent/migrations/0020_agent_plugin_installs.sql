-- 用户插件安装记录：记录用户对平台插件目录中某个插件的安装状态与已授权能力。
-- 由 Agent 服务独立持有，按 user_id 隔离；插件目录本身在代码中定义，不入库。
-- 平台自带且默认安装的插件（如 dinqor）在没有记录时按“全部能力已授权”处理，
-- 因此卸载必须写入 UNINSTALLED 记录，而不是删除行，否则会被默认值重新启用。
CREATE TABLE IF NOT EXISTS agent_plugin_install (
  -- 安装记录主键。
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- 归属用户标识，仅作逻辑归属键，不建立跨服务外键。
  user_id INTEGER NOT NULL,
  -- 插件目录中的稳定标识，如 dinqor、github；取值范围由服务端目录决定。
  plugin_key TEXT NOT NULL,
  -- 安装状态：INSTALLED 已安装并生效；UNINSTALLED 用户主动卸载（保留记录以覆盖默认安装）。
  status TEXT NOT NULL CHECK (status IN ('INSTALLED', 'UNINSTALLED')),
  -- 用户在授权页勾选的能力标识 JSON 数组；只有数组内的能力对应的工具才会提供给智能体。
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  -- 首次安装时间，UTC ISO 8601。
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- 最近一次安装、改授权或卸载的时间，UTC ISO 8601。
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (user_id, plugin_key)
);

CREATE INDEX IF NOT EXISTS idx_agent_plugin_install_user_status
  ON agent_plugin_install (user_id, status);
