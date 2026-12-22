-- 公开文章喜欢记录，每个账号对同一篇文章最多一条
CREATE TABLE IF NOT EXISTS blog_post_like (
  post_id INTEGER NOT NULL REFERENCES blog_post(id) ON DELETE CASCADE, -- 文章编号
  user_id INTEGER NOT NULL, -- 平台用户编号
  PRIMARY KEY (post_id, user_id)
) WITHOUT ROWID;
