-- 单个平台的一轮热榜原子写入一行；NULL 表示旧版，仍从 hot_topic_item 读取。
ALTER TABLE hot_topic_snapshot ADD COLUMN items_json TEXT;
-- 已过期的旧榜单立即停止展示，物理清理分轮进行，避免级联删除打满日写入量。
ALTER TABLE hot_topic_refresh_state ADD COLUMN expired_before TEXT;
-- 按时间分别回收新、旧格式，避免每十分钟扫描所有平台的完整历史。
CREATE INDEX idx_hot_snapshot_compact_expiry ON hot_topic_snapshot(fetched_at) WHERE items_json IS NOT NULL;
CREATE INDEX idx_hot_snapshot_legacy_expiry ON hot_topic_snapshot(fetched_at) WHERE items_json IS NULL;
