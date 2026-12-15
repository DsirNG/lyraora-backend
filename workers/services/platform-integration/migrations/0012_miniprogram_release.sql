-- 小程序云端发布配置；仅保存认证加密后的微信上传私钥与 GitHub PAT，接口绝不回显明文。
CREATE TABLE admin_miniprogram_release_settings (
 id INTEGER PRIMARY KEY CHECK(id=1), -- 全站小程序云端发布单例配置
 appid TEXT NOT NULL, -- 微信小程序 AppID
 github_repo TEXT NOT NULL, -- GitHub 仓库 owner/repo
 github_workflow TEXT NOT NULL, -- GitHub Actions 工作流文件名
 default_branch TEXT NOT NULL, -- 默认构建分支
 default_robot INTEGER NOT NULL CHECK(default_robot BETWEEN 1 AND 30), -- 体验版上传默认 CI 机器人编号
 callback_base_url TEXT NOT NULL, -- GitHub Actions 领密钥与回调的公网 API 根地址
 experience_qrcode_data_url TEXT, -- 固定体验版二维码（data URL 或 HTTPS 图片地址）
 encrypted_private_key TEXT, -- AES-GCM v1 加密的微信代码上传私钥
 encrypted_github_token TEXT, -- AES-GCM v1 加密的 GitHub PAT
 updated_by INTEGER NOT NULL, -- Core 管理员标识
 updated_at TEXT NOT NULL -- UTC 修改时间
);

-- 小程序云端构建与上传任务记录；claim_token 仅保存 SHA-256 哈希，私钥严格一次性领取。
CREATE TABLE miniprogram_release_jobs (
 id TEXT PRIMARY KEY, -- 任务 UUID
 action TEXT NOT NULL CHECK(action IN ('preview','upload')), -- preview=开发预览二维码, upload=上传体验版
 branch TEXT NOT NULL, -- 构建分支
 version TEXT, -- 上传版本号（preview 时为空）
 description TEXT NOT NULL, -- 本次构建或版本备注
 robot INTEGER NOT NULL CHECK(robot BETWEEN 1 AND 30), -- 使用的 CI 机器人编号
 status TEXT NOT NULL CHECK(status IN ('QUEUED','RUNNING','SUCCEEDED','FAILED')), -- 任务状态
 claim_token_hash TEXT NOT NULL, -- 一次性任务令牌的 SHA-256 十六进制哈希
 key_claimed_at TEXT, -- 私钥被领取的 UTC 时间（非空即不可重复领取）
 token_expires_at TEXT NOT NULL, -- 任务令牌过期 UTC 时间
 github_run_id TEXT, -- GitHub Actions 运行 ID
 github_run_url TEXT, -- GitHub Actions 运行日志链接
 qrcode_data_url TEXT, -- 预览二维码 data:image/...（仅 preview 成功时写入）
 qrcode_expires_at TEXT, -- 预览二维码预计过期 UTC 时间
 summary TEXT, -- 成功摘要或脱敏失败原因
 created_by INTEGER NOT NULL, -- 触发管理员标识
 created_at TEXT NOT NULL, -- UTC 创建时间
 completed_at TEXT -- UTC 完成时间
);

CREATE INDEX idx_mp_release_jobs_created ON miniprogram_release_jobs(created_at DESC, id);
