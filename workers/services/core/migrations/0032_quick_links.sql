-- 公共便捷网站入口目录（管理员统一维护，工作台与公开读接口仅展示已启用条目）。
CREATE TABLE quick_links (
  id TEXT PRIMARY KEY, -- 站点记录标识（UUID 或固定 seed 标识）。
  title TEXT NOT NULL, -- 展示名称（1-80 字符）。
  url TEXT NOT NULL, -- 目标网站地址（仅允许 http/https，唯一）。
  description TEXT NOT NULL DEFAULT '', -- 简短说明（0-240 字符）。
  category TEXT NOT NULL DEFAULT '', -- 分类名称（如 AI 工具 / 云服务 / 开发工具）。
  icon_url TEXT, -- 可选自定义图标地址（仅允许 https；为空时前端回退到站点 favicon 与首字母图标）。
  sort_order INTEGER NOT NULL DEFAULT 0, -- 排序权重，数值越小越靠前。
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)), -- 是否展示：1 启用，0 隐藏。
  created_by INTEGER NOT NULL DEFAULT 0, -- 创建管理员用户 ID（0 表示系统预置）。
  updated_by INTEGER NOT NULL DEFAULT 0, -- 最后修改管理员用户 ID。
  created_at INTEGER NOT NULL, -- 创建时间（UTC 毫秒时间戳）。
  updated_at INTEGER NOT NULL -- 最后更新时间（UTC 毫秒时间戳）。
);
CREATE INDEX idx_quick_links_public ON quick_links(enabled, sort_order ASC, created_at ASC);
CREATE UNIQUE INDEX uq_quick_links_url ON quick_links(url);

INSERT OR IGNORE INTO quick_links (
  id, title, url, description, category, icon_url, sort_order, enabled, created_by, updated_by, created_at, updated_at
) VALUES
  ('seed-keenable', 'Keenable', 'https://keenable.ai/', 'AI 搜索与信息发现工具', 'AI 工具', NULL, 10, 1, 0, 0, 1798179600000, 1798179600000),
  ('seed-tavily', 'Tavily', 'https://www.tavily.com/', '面向 AI Agent 的实时网络搜索平台', 'AI 工具', NULL, 20, 1, 0, 0, 1798179600000, 1798179600000);
