-- 博客正文的乐观并发版本；只在正文变动时轮换，浏览量不影响版本。
ALTER TABLE blog_post ADD COLUMN body_version TEXT NOT NULL DEFAULT '';
-- 最近一次局部编辑前的短正文，普通手动覆盖时失效。
ALTER TABLE blog_post ADD COLUMN previous_body_inline TEXT;
-- 最近一次局部编辑前的大正文 OSS 键，不复制大文件到 D1。
ALTER TABLE blog_post ADD COLUMN previous_body_key TEXT;
UPDATE blog_post SET body_version = lower(hex(randomblob(16))) WHERE body_version = '';
-- 新文章也要获得独立版本，不能共用可猜测的初始值。
CREATE TRIGGER blog_post_initial_body_version AFTER INSERT ON blog_post
WHEN NEW.body_version = '' BEGIN
  UPDATE blog_post SET body_version = lower(hex(randomblob(16))) WHERE id = NEW.id;
END;
