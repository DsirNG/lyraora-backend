-- 保存手机号脱敏展示值（如 138****8000），仅用于账户界面展示，不保存完整明文手机号。
ALTER TABLE sys_user ADD COLUMN phone_masked TEXT;

-- 递增未绑定手机号普通用户的认证版本号，使存量访问令牌立即失效并触发重新登录补绑。
UPDATE sys_user
SET auth_version = auth_version + 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE phone_hash IS NULL AND role <> 'ADMIN';

-- 吊销未绑定手机号普通用户的刷新会话，防止通过刷新令牌续签绕过手机号强制绑定。
UPDATE auth_refresh_session
SET status = 'REVOKED',
    revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    revoked_reason = 'PHONE_BINDING_REQUIRED',
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE account_id IN (SELECT id FROM sys_user WHERE phone_hash IS NULL AND role <> 'ADMIN')
  AND status = 'ACTIVE';
