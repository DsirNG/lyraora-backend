-- 供应商余额查询配置：支持 New API / One-API（如 okinto）、DeepSeek、OpenRouter、Moonshot、SiliconFlow 等。
-- balance_provider 为空表示未开启或该供应商不支持余额查询；encrypted_balance_token 使用 AES-GCM 加密存储面板访问令牌。
ALTER TABLE model_provider ADD COLUMN balance_provider TEXT;
ALTER TABLE model_provider ADD COLUMN encrypted_balance_token TEXT;
ALTER TABLE model_provider ADD COLUMN balance_user_id TEXT;
