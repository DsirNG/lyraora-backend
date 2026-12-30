-- 账单排版工坊：首单免费资格（每个用户仅一条，原子抢占）与下载幂等账。
-- 实际积分扣减仍统一写入 points_ledger，由 points_ledger_apply_balance 维护余额。
CREATE TABLE IF NOT EXISTS bill_studio_free (
  user_id INTEGER PRIMARY KEY REFERENCES sys_user(id),
  used_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS bill_studio_download (
  biz_key TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES sys_user(id),
  slug TEXT NOT NULL,
  format TEXT NOT NULL,
  charged INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_bill_studio_download_user ON bill_studio_download(user_id, created_at);
