-- 今日爆款选题（Phase-1 MVP）：各平台热榜的 10 分钟级快照、快照条目与用户保存的选题。
-- 快照只保留最近 48 小时（刷新时清理），用于计算排名变化与生命周期；
-- 保存的选题按属主隔离，(owner_id, platform, normalized_title) 唯一去重。
-- 本迁移只属于 Content Automation D1，不引用其他服务的表。
CREATE TABLE IF NOT EXISTS hot_topic_snapshot (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL,
  board_name TEXT NOT NULL DEFAULT '',
  fetched_at TEXT NOT NULL,
  item_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hot_topic_snapshot_platform_time
  ON hot_topic_snapshot (platform, fetched_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS hot_topic_item (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  snapshot_id INTEGER NOT NULL REFERENCES hot_topic_snapshot(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  rank INTEGER NOT NULL,
  title TEXT NOT NULL,
  normalized_title TEXT NOT NULL,
  url TEXT NOT NULL DEFAULT '',
  hot INTEGER,
  hot_label TEXT NOT NULL DEFAULT '',
  tag TEXT,
  category TEXT,
  UNIQUE (snapshot_id, normalized_title)
);
CREATE INDEX IF NOT EXISTS idx_hot_topic_item_snapshot_rank
  ON hot_topic_item (snapshot_id, rank);
CREATE INDEX IF NOT EXISTS idx_hot_topic_item_platform_title
  ON hot_topic_item (platform, normalized_title);

CREATE TABLE IF NOT EXISTS hot_topic_saved (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  platform TEXT NOT NULL,
  normalized_title TEXT NOT NULL,
  title TEXT NOT NULL,
  topic_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (owner_id, platform, normalized_title)
);
CREATE INDEX IF NOT EXISTS idx_hot_topic_saved_owner_created
  ON hot_topic_saved (owner_id, created_at DESC, id DESC);

-- 单行刷新状态：用条件更新抢占「每 10 分钟至多一次」的刷新名额，避免多实例重复抓取。
CREATE TABLE IF NOT EXISTS hot_topic_refresh_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_attempt_at TEXT,
  last_success_at TEXT
);
INSERT OR IGNORE INTO hot_topic_refresh_state (id, last_attempt_at, last_success_at)
  VALUES (1, NULL, NULL);
