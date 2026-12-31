-- 桌面光标主题目录。二进制资源存放 OSS，本表只保存元数据和发布状态。
CREATE TABLE cursor_themes (
  id TEXT PRIMARY KEY, -- 主题稳定标识，同一 ID 唯一。
  payload TEXT NOT NULL, -- 主题名称、说明、作者、版本、预览地址、包地址及 SHA-256。
  enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)), -- 是否向客户端展示。
  sort_order INTEGER NOT NULL DEFAULT 0, -- 排序权重，升序展示。
  revision INTEGER NOT NULL DEFAULT 1, -- 乐观锁版本，防止并发编辑覆盖。
  updated_by INTEGER NOT NULL, -- 最后操作的管理员 ID。
  updated_at INTEGER NOT NULL -- 最后更新时间，UTC 毫秒。
);
CREATE INDEX idx_cursor_themes_public ON cursor_themes(enabled, sort_order, id);
