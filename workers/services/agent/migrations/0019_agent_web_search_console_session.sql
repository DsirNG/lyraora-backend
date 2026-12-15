-- 为 Tavily 密钥池增加控制台会话授权列，用于同步 https://app.tavily.com/api/account 真实计费用量。
ALTER TABLE agent_web_search_keys
  -- Tavily 控制台 appSession Cookie 的版本化 AES-GCM 密文；NULL 表示未绑定控制台授权。
  ADD COLUMN encrypted_console_session TEXT;

ALTER TABLE agent_web_search_keys
  -- 最近一次从 Tavily 控制台同步的账号邮箱，用于核对绑定归属。
  ADD COLUMN console_account_email TEXT;

ALTER TABLE agent_web_search_keys
  -- 最近一次从 Tavily 控制台同步的月度额度重置时间（ISO 8601）。
  ADD COLUMN console_last_reset TEXT;
