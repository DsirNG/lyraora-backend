-- 外部热榜条目附加证据：仅存公开的计数、发布时间及来源链接，不保存账号凭据或访客信息。
ALTER TABLE hot_topic_item ADD COLUMN evidence_json TEXT;
