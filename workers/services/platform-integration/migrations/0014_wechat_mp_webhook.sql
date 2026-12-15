-- 微信公众号服务器回调路由索引：按 AppID 快速定位凭据属主与消息模式，不含密钥明文。
CREATE TABLE IF NOT EXISTS wechat_mp_webhook_binding (
  -- 微信公众号 AppID（wx 开头 18 位标识），用于接收微信服务器推送时定位属主。
  app_id TEXT PRIMARY KEY NOT NULL,
  -- 归属的 DinQorAI 用户 ID，每个用户仅绑定一个当前生效的公众号。
  user_id INTEGER NOT NULL UNIQUE CHECK (user_id > 0),
  -- 工作模式：publish_only=仅内容同步（保留微信底部菜单），publish_and_reply=内容同步+消息自动回复。
  integration_mode TEXT NOT NULL CHECK (integration_mode IN ('publish_only', 'publish_and_reply')),
  -- 索引记录最后更新时间，UTC ISO-8601 文本。
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
