-- 对话语音回复（Azure Speech）管理端配置；仅管理员可维护，密钥 AES-GCM 加密存储、只进不出。
-- 未写入本表时运行时回退到 AZURE_* 环境变量；一旦管理员保存过，以本表为准（含清除密钥）。
CREATE TABLE IF NOT EXISTS agent_tts_settings (
  -- 单例配置标识，固定为 1。
  id INTEGER PRIMARY KEY CHECK (id = 1),
  -- 是否启用语音合成：0 关闭，1 启用。默认关闭，填好密钥并在管理端打开后才生效。
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  -- Azure Speech 密钥的版本化 AES-GCM 密文；NULL 表示未配置或已清除。
  encrypted_api_key TEXT,
  -- Azure Speech 资源区域代码（如 eastasia），须在代码白名单内。
  region TEXT NOT NULL DEFAULT 'eastasia',
  -- 默认音色，须在代码白名单内。
  default_voice TEXT NOT NULL DEFAULT 'zh-CN-XiaoxiaoNeural',
  -- 自设月度字符预算（压在 F0 免费额度之下）。
  monthly_char_budget INTEGER NOT NULL DEFAULT 450000 CHECK (monthly_char_budget >= 0),
  -- 仅站长可动用的预留字符数，不超过月度预算。
  owner_reserve_chars INTEGER NOT NULL DEFAULT 150000 CHECK (owner_reserve_chars >= 0),
  -- 非站长用户每日字符上限。
  user_daily_char_cap INTEGER NOT NULL DEFAULT 20000 CHECK (user_daily_char_cap >= 0),
  -- 站长用户 ID 的 JSON 数组（如 [1,2]），不受每日上限约束且可动用预留额度。
  owner_user_ids TEXT NOT NULL DEFAULT '[]',
  -- 最后修改配置的管理员用户标识，仅作审计引用，不建立跨服务外键。
  updated_by INTEGER NOT NULL,
  -- 最后修改时间，UTC ISO 8601。
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
