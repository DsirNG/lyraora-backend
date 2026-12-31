-- 桌面光标主题永久领取与积分购买权益；领取或购买后永久拥有，不受会员到期或限免结束影响。
CREATE TABLE cursor_theme_entitlements (
  user_id INTEGER NOT NULL, -- 领取或购买的用户 ID（对应 sys_user.id）
  theme_id TEXT NOT NULL, -- 光标主题稳定标识（对应 cursor_themes.id）
  source TEXT NOT NULL CHECK (source IN ('tier_claim', 'free_claim', 'purchase')), -- 获取来源：会员档位领取 / 限免领取 / 积分购买
  required_tier TEXT NOT NULL DEFAULT 'FREE' CHECK (required_tier IN ('FREE', 'PLUS', 'PRO', 'ULTRA')), -- 领取时的最低会员档位（用于展示每月各档位领取数量）
  paid_milli_points INTEGER NOT NULL DEFAULT 0 CHECK (paid_milli_points >= 0), -- 积分购买实付毫积分（1 积分 = 1000）
  claimed_month TEXT NOT NULL, -- 领取所属自然月（UTC+8，格式 YYYY-MM）
  created_at INTEGER NOT NULL, -- 首次领取或购买时间（UTC 毫秒）
  PRIMARY KEY (user_id, theme_id)
);
CREATE INDEX idx_cursor_entitlements_user_month ON cursor_theme_entitlements(user_id, claimed_month, source, required_tier);
CREATE INDEX idx_cursor_entitlements_theme ON cursor_theme_entitlements(theme_id, source);
