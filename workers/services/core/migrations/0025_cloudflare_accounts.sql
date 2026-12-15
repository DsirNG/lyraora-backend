-- Core 拥有的 Cloudflare 多账号只读接入目录，用于管理端查看账号下 Workers/Pages/D1 与免费额度消耗。
CREATE TABLE admin_cloudflare_accounts (
 id TEXT PRIMARY KEY, -- 账号接入记录 UUID
 label TEXT NOT NULL, -- 管理员自定义账号标签（如 主后端 / 前端 / AI 账号）
 account_id TEXT NOT NULL, -- Cloudflare 32 位十六进制 Account ID
 account_name TEXT NOT NULL DEFAULT '', -- 从 Cloudflare API 同步回来的官方账号名称
 account_email TEXT NOT NULL DEFAULT '', -- 管理员填写的账号邮箱备注，便于区分
 plan_tier TEXT NOT NULL DEFAULT 'free' CHECK(plan_tier IN ('free','paid')), -- 计费档位（free 免费版 / paid 付费版，用于额度上限参考）
 api_token_encrypted TEXT NOT NULL, -- AES-256-GCM 加密后的只读 Cloudflare API Token，绝不明文返回
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('ready','degraded','error','pending')), -- 最近一次同步状态
 last_synced_at TEXT, -- 最近成功同步 UTC 时间
 last_error TEXT, -- 最近一次归一化同步错误说明，不含凭据
 last_snapshot_json TEXT, -- 最近一次同步的 Workers/Pages/D1 与当日免费额度快照 JSON
 created_at TEXT NOT NULL, -- 创建 UTC 时间
 updated_at TEXT NOT NULL, -- 最近修改 UTC 时间
 updated_by INTEGER NOT NULL -- 最近修改的管理员用户 ID
);
CREATE UNIQUE INDEX idx_cloudflare_accounts_account_id ON admin_cloudflare_accounts(account_id);
