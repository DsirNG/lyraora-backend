-- 贴图预览的微信草稿回执。结果未知时保留占位，禁止自动重复投递。
CREATE TABLE IF NOT EXISTS wechat_picture_draft (
  user_id INTEGER NOT NULL, -- 所属用户
  preview_id TEXT NOT NULL, -- 不可变预览编号
  app_id TEXT NOT NULL, -- 目标公众号
  media_id TEXT, -- 微信返回的草稿编号，空值代表尚未确认
  image_ids TEXT, -- 按预览顺序保存的微信永久素材编号，用于回读校验
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, -- 首次请求时间
  PRIMARY KEY(user_id, preview_id)
);
