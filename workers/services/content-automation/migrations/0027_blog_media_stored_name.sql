-- 公开图片按存储文件名定位，跳过未分配文件名的历史记录。同名文件按原行号顺序查找。
CREATE INDEX idx_blog_media_stored_name ON blog_media_asset(stored_name) WHERE stored_name IS NOT NULL;
