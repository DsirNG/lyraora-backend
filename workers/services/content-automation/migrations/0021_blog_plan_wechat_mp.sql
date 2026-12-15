-- 为定时发文计划表新增微信公众号草稿箱同步开关（0=不同步，1=自动同步到公众号草稿箱，随计划生命周期保留）
ALTER TABLE blog_content_plan ADD COLUMN sync_wechat_mp INTEGER NOT NULL DEFAULT 0 CHECK (sync_wechat_mp IN (0, 1));

-- 为定时发文执行记录表新增微信公众号同步状态（枚举：UNSET / PENDING / SUCCEEDED / FAILED）
ALTER TABLE blog_plan_run ADD COLUMN wechat_mp_status TEXT;

-- 为定时发文执行记录表新增微信公众号同步失败错误码（成功或未启用时为 NULL）
ALTER TABLE blog_plan_run ADD COLUMN wechat_mp_error_code TEXT;

-- 为定时发文执行记录表新增微信公众号同步失败错误详情（成功或未启用时为 NULL）
ALTER TABLE blog_plan_run ADD COLUMN wechat_mp_error_message TEXT;

-- 为定时发文执行记录表新增微信公众号草稿或发布外部标识（如 draft media_id，未同步时为 NULL）
ALTER TABLE blog_plan_run ADD COLUMN wechat_mp_external_id TEXT;

-- 为定时发文执行记录表新增微信公众号同步目标链接（个人号草稿箱或认证号发布链接，未同步时为 NULL）
ALTER TABLE blog_plan_run ADD COLUMN wechat_mp_url TEXT;
