-- 记录每次站外同步实际落成的形态：draft 表示只进了平台草稿箱，published 表示已公开。
-- 历史记录留空，读取方按平台默认形态兜底。
ALTER TABLE blog_publish_record ADD COLUMN delivery TEXT;
