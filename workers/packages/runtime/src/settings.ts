import {
  apiError,
  adminSuccess,
  deriveMasterSubkey,
  maskSecret,
  projectedAdmin,
  resolveOutgoingServiceToken,
  type D1Binding,
  type ServiceEnvironment,
} from "@dinqor/worker-runtime";

export type SettingsOwner =
  | "core"
  | "agent"
  | "payment"
  | "content-automation"
  | "platform-integration"
  | "bloghtml-preview"
  | "sms";

export type ControlPlaneOwner = "shared" | "gateway";
export type AnySettingsOwner = SettingsOwner | ControlPlaneOwner;

type FieldType = "text" | "secret" | "boolean" | "integer" | "url" | "json";
export interface Field {
  key: string;
  type: FieldType;
  max?: number;
  min?: number;
  defaultValue?: string;
}
const field = (
  key: string,
  type: FieldType = "text",
  max?: number,
  min = 0,
): Field => ({ key, type, max, min });
const storageCenter: Field[] = [
  field("STORAGE_SERVICE_URL", "url"),
  field("STORAGE_SERVICE_TOKEN", "secret"),
  field("STORAGE_SERVICE_ENABLED", "boolean"),
];
const storageConnectionKeys = ["STORAGE_SERVICE_URL", "STORAGE_SERVICE_TOKEN"] as const;

/** A URL and its credential form one connection; never mix local and shared halves. */
function storageConnectionIsLocal(values: Record<string, string>): boolean {
  return storageConnectionKeys.some(key => Object.hasOwn(values, key));
}
const oss: Field[] = [
  field("ALIYUN_OSS_ENDPOINT"),
  field("ALIYUN_OSS_REGION"),
  field("ALIYUN_OSS_BUCKET"),
  field("ALIYUN_OSS_LEGACY_BUCKET"),
  field("ALIYUN_OSS_ACCESS_KEY_ID", "secret"),
  field("ALIYUN_OSS_ACCESS_KEY_SECRET", "secret"),
];

/** Global profiles stored in Core D1 and distributed to downstream Workers. */
export const CONTROL_PLANE_SETTINGS_FIELDS: Record<ControlPlaneOwner, Field[]> = {
  shared: [
    ...storageCenter.filter(f => f.key !== "STORAGE_SERVICE_ENABLED"),
    ...oss,
    field("MAIL_FROM"),
    field("RESEND_API_KEY", "secret"),
  ],
  gateway: [
    field("CORS_ALLOWED_ORIGINS"),
    field("GATEWAY_RATE_LIMIT_ENABLED", "boolean"),
    field("GATEWAY_SOFT_RATE_LIMIT_PER_MINUTE", "integer", 60000, 10),
    field("GATEWAY_MAINTENANCE_SERVICES", "json"),
    field("GATEWAY_MAINTENANCE_MESSAGE"),
  ],
};

/** Services that inherit values from the global `shared` profile. */
export const SHARED_TARGET_OWNERS: readonly SettingsOwner[] = [
  "core",
  "agent",
  "content-automation",
  "platform-integration",
  "bloghtml-preview",
];

/** Complete persisted field catalog. Public editing is partitioned by settingsSection; trust roots and topology remain deployment-owned. */
export const SETTINGS_FIELDS: Record<SettingsOwner, Field[]> = {
  core: [
    field("SERVICE_REGISTRY_ALLOWED_HOSTS"),
    ...[
      field("ALIYUN_PNVS_ENABLED", "boolean"),
      field("ALIYUN_PNVS_ACCESS_KEY_ID", "secret"),
      field("ALIYUN_PNVS_ACCESS_KEY_SECRET", "secret"),
      field("ALIYUN_PNVS_SIGN_NAME"),
      field("ALIYUN_PNVS_TEMPLATE_CODE"),
      field("ALIYUN_PNVS_SCHEME_NAME"),
      field("ALIYUN_PNVS_DAILY_LIMIT", "integer", 10000, 1),
      field("ALIYUN_PNVS_PRIVACY_URL", "url"),
      field("ALIYUN_PNVS_TERMS_URL", "url"),
    ],
    ...oss,
    ...storageCenter,
    field("STORAGE_ADMIN_TOKEN", "secret"),
    field("BILLING_ENABLED", "boolean"),
    ...[
      "GRANT_REGISTER",
      "PRE_CHECK_MIN_BALANCE",
      "INPUT_MILLI_PER_1K_TOKEN",
      "OUTPUT_MILLI_PER_1K_TOKEN",
      "CACHED_MILLI_PER_1K_TOKEN",
      "FLAT_EMAIL_REMINDER",
      "FLAT_CSDN_PUBLISH",
      "FLAT_JUEJIN_PUBLISH",
    ].map((key) => field(`BILLING_${key}`, "integer", 1_000_000_000)),
    field("BILLING_MODEL_PRICES_JSON", "json"),
    field("ADMIN_MODEL_GATEWAY_ENABLED", "boolean"),
    field("BLOG_AGENT_WEB_SEARCH_ENABLED", "boolean"),
    field("RECITATION_ENABLED", "boolean"),
    field("RECITATION_MAX_AUDIO_BYTES", "integer", 104857600, 1),
    field("RECITATION_WORKER_BATCH_SIZE", "integer", 100, 1),
    field("RECITATION_STALE_CLAIM_SECONDS", "integer", 86400, 30),
    field("RECITATION_OSS_OBJECT_PREFIX"),
    field("WECHAT_MINIAPP_APP_ID"),
    field("WECHAT_MINIAPP_APP_SECRET", "secret"),
    field("WECHAT_MINIAPP_LOGIN_PAGE"),
    field("WECHAT_MINIAPP_CODE2SESSION_URL", "url"),
    field("WECHAT_MINIAPP_ENV_VERSION"),
    { ...field("WECHAT_MINIAPP_PHONE_BIND_REQUIRED", "boolean"), defaultValue: "false" },
  ],
  agent: [
    ...oss,
    field("AGENT_OSS_OBJECT_PREFIX"),
    field("AGENT_GENERATED_MEDIA_OSS_PREFIX"),
    field("AGENT_MEDIA_PUBLIC_BASE_URL", "url"),
    field("PPT_RENDERER_URL", "url"),
    field("PPT_RENDERER_TOKEN", "secret"),
    field("DOCUMENT_CONVERTER_URL", "url"),
    field("DOCUMENT_CONVERTER_TOKEN", "secret"),
    field("CODE_SANDBOX_URL", "url"),
    field("CODE_SANDBOX_TOKEN", "secret"),
    field("STORAGE_SERVICE_URL", "url"),
    field("STORAGE_SERVICE_TOKEN", "secret"),
    field("STORAGE_ADMIN_TOKEN", "secret"),
    field("STORAGE_SERVICE_ENABLED", "boolean"),
    { ...field("AGENT_EXEC_AUTO_CONTINUE", "boolean"), defaultValue: "true" },
    { ...field("AGENT_EXEC_MAX_SEGMENTS", "integer", 8, 1), defaultValue: "8" },
    { ...field("AGENT_EXEC_FAILURE_LIMIT", "integer", 3, 1), defaultValue: "2" },
    { ...field("AGENT_EXEC_REVIEW_LIMIT", "integer", 3, 0), defaultValue: "3" },
    { ...field("AGENT_EXEC_AUTO_DISCOVERY", "boolean"), defaultValue: "true" },
    { ...field("AGENT_EXEC_VISUAL_REVIEW", "boolean"), defaultValue: "true" },
    field("AGENT_CHAT_ENABLED", "boolean"),
    { ...field("AGENT_MINIAPP_CHAT_ENABLED", "boolean"), defaultValue: "true" },
    field("AGENT_MCP_CLIENT_ENABLED", "boolean"),
    // Plugin gallery OAuth apps; a provider stays "coming soon" until its client id and secret are set.
    field("GITHUB_OAUTH_CLIENT_ID"),
    field("GITHUB_OAUTH_CLIENT_SECRET", "secret"),
    field("GOOGLE_OAUTH_CLIENT_ID"),
    field("GOOGLE_OAUTH_CLIENT_SECRET", "secret"),
    field("NOTION_OAUTH_CLIENT_ID"),
    field("NOTION_OAUTH_CLIENT_SECRET", "secret"),
    field("PLUGIN_OAUTH_PUBLIC_API_BASE", "url"),
    field("PLUGIN_OAUTH_FRONTEND_URL", "url"),
    field("AGENT_WEB_SEARCH_ENABLED", "boolean"),
    field("TAVILY_API_KEY", "secret"),
    { ...field("TENCENT_ASR_ENABLED", "boolean"), defaultValue: "false" },
    field("TENCENT_ASR_SECRET_ID", "secret"),
    field("TENCENT_ASR_SECRET_KEY", "secret"),
    { ...field("TENCENT_ASR_REGION"), defaultValue: "ap-singapore" },
    field("TENCENT_ASR_ENDPOINT"),
    { ...field("TENCENT_ASR_ENGINE"), defaultValue: "16k_zh" },
    field("AGENT_MODEL_BASE_URL", "url"),
    field("AGENT_MODEL_API_KEY", "secret"),
    field("AGENT_MODEL_NAME"),
    field("AGENT_MODEL_API_STYLE"),
    field("AGENT_MODEL_CONTEXT"),
    field("AGENT_IMAGE_MODEL_BASE_URL", "url"),
    field("AGENT_IMAGE_MODEL_API_KEY", "secret"),
    field("AGENT_IMAGE_MODEL_NAME"),
    field("AGENT_IMAGE_MODEL_API_STYLE"),
    field("AGENT_IMAGE_MODEL_SIZE"),
    field("WEATHER_USER_AGENT"),
    field("WEATHER_GEOCODING_URL", "url"),
    field("WEATHER_FORECAST_URL", "url"),
  ],
  payment: [
    field("WECHAT_VIRTUAL_PAY_MESSAGE_TOKEN", "secret"),
    field("WECHAT_VIRTUAL_PAY_API_BASE_URL", "url"),
    field("ALIPAY_ENABLED", "boolean"),
    field("ALIPAY_ENVIRONMENT"),
    field("ALIPAY_APP_ID"),
    field("ALIPAY_SELLER_ID"),
    field("ALIPAY_PRIVATE_KEY", "secret"),
    field("ALIPAY_PUBLIC_KEY", "secret"),
    field("ALIPAY_RETURN_URL", "url"),
    field("ALIPAY_NOTIFY_URL", "url"),
    field("ALIPAY_PRODUCTS", "json"),
    field("ALIPAY_REFUNDS_ENABLED", "boolean"),
  ],
  "content-automation": [
    ...oss,
    ...storageCenter,
    field("CONTENT_OSS_PUBLIC_BASE_URL", "url"),
    field("CONTENT_MEDIA_PUBLIC_BASE_URL", "url"),
    field("CONTENT_OSS_OBJECT_PREFIX"),
    field("CONTENT_MEDIA_OSS_OBJECT_PREFIX"),
    field("MAIL_FROM"),
    field("EMAIL_REMINDER_MINIMUM_LEAD_SECONDS", "integer", 86400, 1),
    field("EMAIL_REMINDER_DISPLAY_ZONE"),
    // 今日爆款选题：默认关闭，开启前需评估第三方榜单数据的商用授权风险。
    field("HOT_TOPICS_ENABLED", "boolean"),
    field("HOT_TOPICS_AGGREGATOR_URL", "url"),
    { ...field("CONTENT_MINIAPP_ARTICLES_ENABLED", "boolean"), defaultValue: "true" },
  ],
  "platform-integration": [
    ...oss,
    ...storageCenter,
    field("PLATFORM_OSS_PREFIX"),
    field("PLATFORM_FILE_ACCESS_URL"),
    field("PLATFORM_PUBLIC_BASE_URL", "url"),
    field("RESEND_API_KEY", "secret"),
    field("MAIL_FROM"),
    field("PLATFORM_CSDN_API_KEY", "secret"),
    field("PLATFORM_CSDN_WEB_CONSOLE_SECRET", "secret"),
    field("PLATFORM_CSDN_ACCOUNT_API_KEY", "secret"),
    field("PLATFORM_CSDN_ACCOUNT_API_SECRET", "secret"),
    // 发布开关是平台业务配置，与 MCP 外部入口开关无关；默认开启以保持既有行为。
    ...["CSDN", "JUEJIN", "WECHAT_MP"].map((key) => ({
      ...field(`PLATFORM_${key}_PUBLISHING_ENABLED`, "boolean"),
      defaultValue: "true",
    })),
    ...["UNIFIED", "BLOG", "CSDN", "DUAL", "JUEJIN", "WECHAT_MP", "OAUTH"].map((key) =>
      field(`MCP_${key}_ENABLED`, "boolean"),
    ),
    field("MCP_OAUTH_PUBLIC_BASE_URL", "url"),
    field("MCP_OAUTH_FRONTEND_URL", "url"),
    field("JUEJIN_API_BASE_URL", "url"),
    field("JUEJIN_DEFAULT_AID"),
    field("JUEJIN_CATALOG_FRESHNESS_HOURS", "integer", 8760, 1),
    field("WECHAT_MP_API_BASE_URL", "url"),
    field("WECHAT_MP_PROXY_TOKEN", "secret"),
    field("WECHAT_MP_EGRESS_IP"),
    field("WECHAT_MP_PUBLIC_WEBHOOK_BASE_URL", "url"),
  ],
  "bloghtml-preview": [
    ...oss,
    ...storageCenter,
    field("BLOG_HTML_PREVIEW_STORAGE_MODE"),
    field("BLOG_HTML_PREVIEW_PAGE_URL_PATTERN"),
    field("BLOG_HTML_PREVIEW_FRAME_ANCESTORS"),
    field("BLOG_HTML_PREVIEW_TTL_SECONDS", "integer", 86400, 60),
    field("BLOG_HTML_PREVIEW_MAX_CODE_BYTES", "integer", 2097152, 1024),
    field("BLOG_HTML_PREVIEW_RATE_LIMIT_MAX_REQUESTS", "integer", 1000, 1),
    field("BLOG_HTML_PREVIEW_RATE_LIMIT_WINDOW_SECONDS", "integer", 3600, 1),
    field("BLOG_HTML_PREVIEW_OSS_PREFIX"),
  ],
  sms: [
    field("HERO_SMS_ENABLED", "boolean"),
    field("HERO_SMS_API_KEY", "secret"),
    field("HERO_SMS_BASE_URL", "url"),
    { ...field("BEE_SMS_ENABLED", "boolean"), defaultValue: "false" },
    field("BEE_SMS_API_KEY", "secret"),
    field("BEE_SMS_BASE_URL", "url"),
    { ...field("SMS_PRICE_MARKUP_PERCENT", "integer", 500, 0), defaultValue: "0" },
  ],
};

/** Shared with billing execution so administrators see the actual fallback policy. */
export const BILLING_DEFAULTS = {
  BILLING_ENABLED: "true",
  BILLING_GRANT_REGISTER: "2000000",
  BILLING_PRE_CHECK_MIN_BALANCE: "1000",
  BILLING_INPUT_MILLI_PER_1K_TOKEN: "50",
  BILLING_OUTPUT_MILLI_PER_1K_TOKEN: "200",
  BILLING_CACHED_MILLI_PER_1K_TOKEN: "5",
  BILLING_FLAT_EMAIL_REMINDER: "5000",
  BILLING_FLAT_CSDN_PUBLISH: "10000",
  BILLING_FLAT_JUEJIN_PUBLISH: "10000",
  BILLING_MODEL_PRICES_JSON: "{}",
} as const;

/** One editing owner per field; encrypted legacy values remain readable during the UI split. */
export type SettingsSection = "runtime" | "billing" | "payment" | "wechat" | "mail" | "models" | "search" | "platform" | "publishing" | "storage";
export const SETTINGS_SECTIONS: readonly SettingsSection[] = ["runtime", "billing", "payment", "wechat", "mail", "models", "search", "platform", "publishing", "storage"];

const RUNTIME_SETTING_KEYS = new Set([
  "SERVICE_REGISTRY_ALLOWED_HOSTS",
  "CORS_ALLOWED_ORIGINS", "GATEWAY_RATE_LIMIT_ENABLED",
  "GATEWAY_SOFT_RATE_LIMIT_PER_MINUTE", "GATEWAY_MAINTENANCE_SERVICES",
  "GATEWAY_MAINTENANCE_MESSAGE", "STORAGE_SERVICE_URL", "STORAGE_SERVICE_TOKEN",
  "STORAGE_SERVICE_ENABLED", "STORAGE_ADMIN_TOKEN", "PPT_RENDERER_URL",
  "PPT_RENDERER_TOKEN", "DOCUMENT_CONVERTER_URL", "DOCUMENT_CONVERTER_TOKEN",
  "CODE_SANDBOX_URL", "CODE_SANDBOX_TOKEN",
  "AGENT_EXEC_AUTO_CONTINUE",
  "AGENT_EXEC_MAX_SEGMENTS",
  "AGENT_EXEC_FAILURE_LIMIT",
  "AGENT_EXEC_REVIEW_LIMIT",
  "AGENT_EXEC_AUTO_DISCOVERY",
  "AGENT_EXEC_VISUAL_REVIEW",
  "AGENT_CHAT_ENABLED", "AGENT_MINIAPP_CHAT_ENABLED", "CONTENT_MINIAPP_ARTICLES_ENABLED", "AGENT_MCP_CLIENT_ENABLED", "WEATHER_USER_AGENT", "WEATHER_GEOCODING_URL",
  "GITHUB_OAUTH_CLIENT_ID", "GITHUB_OAUTH_CLIENT_SECRET", "GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET",
  "NOTION_OAUTH_CLIENT_ID", "NOTION_OAUTH_CLIENT_SECRET",
  "PLUGIN_OAUTH_PUBLIC_API_BASE", "PLUGIN_OAUTH_FRONTEND_URL",
  "WEATHER_FORECAST_URL", "RECITATION_ENABLED", "RECITATION_MAX_AUDIO_BYTES",
  "HOT_TOPICS_ENABLED", "HOT_TOPICS_AGGREGATOR_URL",
  "RECITATION_WORKER_BATCH_SIZE", "RECITATION_STALE_CLAIM_SECONDS",
  "BLOG_HTML_PREVIEW_PAGE_URL_PATTERN",
  "BLOG_HTML_PREVIEW_FRAME_ANCESTORS", "BLOG_HTML_PREVIEW_TTL_SECONDS",
  "BLOG_HTML_PREVIEW_MAX_CODE_BYTES", "BLOG_HTML_PREVIEW_RATE_LIMIT_MAX_REQUESTS",
  "BLOG_HTML_PREVIEW_RATE_LIMIT_WINDOW_SECONDS",
  "HERO_SMS_ENABLED", "HERO_SMS_API_KEY", "HERO_SMS_BASE_URL",
  "BEE_SMS_ENABLED", "BEE_SMS_API_KEY", "BEE_SMS_BASE_URL", "SMS_PRICE_MARKUP_PERCENT",
  "TENCENT_ASR_ENABLED", "TENCENT_ASR_SECRET_ID", "TENCENT_ASR_SECRET_KEY",
  "TENCENT_ASR_REGION", "TENCENT_ASR_ENDPOINT", "TENCENT_ASR_ENGINE",
]);

export function settingsSection(key: string): SettingsSection {
  if (RUNTIME_SETTING_KEYS.has(key)) return "runtime";
  if (key.startsWith("ALIYUN_PNVS_")) return "platform";
  if (key.startsWith("BILLING_")) return "billing";
  if (key.startsWith("ALIPAY_") || key.startsWith("WECHAT_VIRTUAL_PAY_")) return "payment";
  if (key.startsWith("WECHAT_MINIAPP_")) return "wechat";
  if (key === "MAIL_FROM" || key === "RESEND_API_KEY" || key.startsWith("EMAIL_REMINDER_")) return "mail";
  if (key.includes("OSS") || key === "AGENT_MEDIA_PUBLIC_BASE_URL" || key === "CONTENT_MEDIA_PUBLIC_BASE_URL" || key === "PLATFORM_FILE_ACCESS_URL" || key === "PLATFORM_PUBLIC_BASE_URL" || key === "BLOG_HTML_PREVIEW_STORAGE_MODE") return "storage";
  if (key.startsWith("AGENT_MODEL_") || key.startsWith("AGENT_IMAGE_MODEL_") || key === "ADMIN_MODEL_GATEWAY_ENABLED") return "models";
  if (key === "TAVILY_API_KEY" || key.includes("WEB_SEARCH_ENABLED")) return "search";
  // 发布平台业务配置（各平台密钥、接口地址、发布开关）与 MCP 外部入口开关分开管理。
  if (key.endsWith("_PUBLISHING_ENABLED")
    || (key.startsWith("PLATFORM_CSDN_") && !key.endsWith("TIMEOUT_SECONDS"))
    || key.startsWith("JUEJIN_")
    || key.startsWith("WECHAT_MP_")) return "publishing";
  if (key.startsWith("MCP_")) return "platform";
  throw new Error(`Setting requires an explicit editing owner: ${key}`);
}

export type SettingsSectionFilter = SettingsSection | "all";

function publicSection(pathname: string, owner: AnySettingsOwner): SettingsSectionFilter | null {
  if (pathname === `/api/admin/runtime-settings/${owner}`) return "runtime";
  const prefix = `/api/admin/settings/${owner}/`;
  if (!pathname.startsWith(prefix)) return null;
  const section = pathname.slice(prefix.length);
  if (section === "all") return "all";
  return SETTINGS_SECTIONS.includes(section as SettingsSection) && section !== "runtime"
    ? (section as SettingsSection)
    : null;
}

export interface RuntimeSettingsEnvironment extends ServiceEnvironment {
  RUNTIME_SETTINGS_ENABLED?: string;
  RUNTIME_SETTINGS_ENCRYPTION_KEY?: string;
}

interface SettingsRow {
  revision: number;
  encrypted_values: string;
  updated_at: string;
  updated_by: number;
}
interface SharedSettingsRow {
  shared_revision: number;
  encrypted_values: string;
  synced_at: string;
}
interface SettingsRepository {
  find(): Promise<SettingsRow | null>;
  save(
    revision: number,
    cipher: string,
    operator: number,
    keys: string[],
  ): Promise<boolean>;
  findShared(): Promise<SharedSettingsRow | null>;
  saveShared(sharedRevision: number, cipher: string): Promise<boolean>;
}

const ISOLATE_CACHE_TTL_MS = 120_000;
interface CachedSettings {
  expiresAt: number;
  overrides: Record<string, string>;
  shared: Record<string, string>;
}
const isolateSettingsCache = new WeakMap<D1Binding, Map<string, CachedSettings>>();

function clearIsolateCache(db: D1Binding | undefined): void {
  if (db) isolateSettingsCache.delete(db);
}

/** Queries only the current service's database. Audit contains field names, never values. */
class D1SettingsMapper implements SettingsRepository {
  private readonly db: D1Binding;
  constructor(db: D1Binding) {
    this.db = db;
  }
  find() {
    return this.db
      .prepare(
        "SELECT revision, encrypted_values, updated_at, updated_by FROM admin_runtime_settings WHERE id=1",
      )
      .first<SettingsRow>();
  }
  async save(
    revision: number,
    cipher: string,
    operator: number,
    keys: string[],
  ) {
    const now = new Date().toISOString();
    // RETURNING distinguishes a stale revision from a successful conditional write.
    const statement =
      revision === 0
        ? this.db
            .prepare(
              `INSERT INTO admin_runtime_settings(id,revision,encrypted_values,updated_at,updated_by,changed_keys)
        VALUES(1,1,?,?,?,?) ON CONFLICT(id) DO NOTHING RETURNING revision`,
            )
            .bind(cipher, now, operator, JSON.stringify(keys))
        : this.db
            .prepare(
              `UPDATE admin_runtime_settings SET revision=revision+1, encrypted_values=?, updated_at=?, updated_by=?, changed_keys=?
        WHERE id=1 AND revision=? RETURNING revision`,
            )
            .bind(cipher, now, operator, JSON.stringify(keys), revision);
    const rows = await statement.all<{ revision: number }>();
    return !!rows.results?.length;
  }
  async findShared(): Promise<SharedSettingsRow | null> {
    try {
      return await this.db
        .prepare(
          "SELECT shared_revision, encrypted_values, synced_at FROM admin_shared_runtime_settings WHERE id=1",
        )
        .first<SharedSettingsRow>();
    } catch (error) {
      if (error instanceof Error && /no such table/i.test(error.message)) {
        return null;
      }
      throw error;
    }
  }
  async saveShared(sharedRevision: number, cipher: string): Promise<boolean> {
    const now = new Date().toISOString();
    const result = await this.db
      .prepare(
        `INSERT INTO admin_shared_runtime_settings(id,shared_revision,encrypted_values,synced_at)
         VALUES(1,?,?,?)
         ON CONFLICT(id) DO UPDATE SET shared_revision=excluded.shared_revision, encrypted_values=excluded.encrypted_values, synced_at=excluded.synced_at
         WHERE excluded.shared_revision > admin_shared_runtime_settings.shared_revision`,
      )
      .bind(sharedRevision, cipher, now)
      .run();
    return result.meta.changes > 0;
  }
}

/** Cluster-scoped settings repository backed by Core D1 (`admin_cluster_settings`). */
class D1ClusterSettingsMapper implements SettingsRepository {
  private readonly db: D1Binding;
  private readonly scope: ControlPlaneOwner;
  constructor(db: D1Binding, scope: ControlPlaneOwner) {
    this.db = db;
    this.scope = scope;
  }
  find() {
    return this.db
      .prepare(
        "SELECT revision, encrypted_values, updated_at, updated_by FROM admin_cluster_settings WHERE scope=?",
      )
      .bind(this.scope)
      .first<SettingsRow>();
  }
  async save(
    revision: number,
    cipher: string,
    operator: number,
    keys: string[],
  ) {
    const now = new Date().toISOString();
    const statement =
      revision === 0
        ? this.db
            .prepare(
              `INSERT INTO admin_cluster_settings(scope,revision,encrypted_values,updated_at,updated_by,changed_keys)
               VALUES(?,1,?,?,?,?) ON CONFLICT(scope) DO NOTHING RETURNING revision`,
            )
            .bind(this.scope, cipher, now, operator, JSON.stringify(keys))
        : this.db
            .prepare(
              `UPDATE admin_cluster_settings SET revision=revision+1, encrypted_values=?, updated_at=?, updated_by=?, changed_keys=?
               WHERE scope=? AND revision=? RETURNING revision`,
            )
            .bind(cipher, now, operator, JSON.stringify(keys), this.scope, revision);
    const rows = await statement.all<{ revision: number }>();
    return !!rows.results?.length;
  }
  async findShared(): Promise<SharedSettingsRow | null> {
    return null;
  }
  async saveShared(): Promise<boolean> { return false; }
}

export class RuntimeSettingsError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const encode = (bytes: Uint8Array) => {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
};
const decode = (value: string) =>
  Uint8Array.from(atob(value), (c) => c.charCodeAt(0));

function fieldsFor(owner: AnySettingsOwner): Field[] {
  if (owner === "shared" || owner === "gateway") {
    return CONTROL_PLANE_SETTINGS_FIELDS[owner];
  }
  return SETTINGS_FIELDS[owner];
}

function isRuntimeEnabled(env: RuntimeSettingsEnvironment): boolean {
  if (env.RUNTIME_SETTINGS_ENABLED === "true") return true;
  if (env.RUNTIME_SETTINGS_ENCRYPTION_KEY) return true;
  try {
    return decode(env.MASTER_ENCRYPTION_KEY ?? "").byteLength === 32;
  } catch {
    return false;
  }
}

async function resolveEncryptionKeyBase64(
  env: RuntimeSettingsEnvironment,
  owner: AnySettingsOwner,
): Promise<string | null> {
  if (env.RUNTIME_SETTINGS_ENCRYPTION_KEY !== undefined) {
    try {
      return decode(env.RUNTIME_SETTINGS_ENCRYPTION_KEY).byteLength === 32
        ? env.RUNTIME_SETTINGS_ENCRYPTION_KEY
        : null;
    } catch {
      return null;
    }
  }
  const derived = await deriveMasterSubkey(env.MASTER_ENCRYPTION_KEY, `runtime:${owner}:v1`);
  return derived ?? null;
}

function validateFieldValue(key: string, value: string, spec: Field): void {
  if (
    value.length > (spec.type === "json" ? 16000 : 8000) ||
    (spec.type !== "secret" &&
      spec.type !== "json" &&
      /[\u0000-\u001f\u007f]/.test(value))
  ) {
    throw new RuntimeSettingsError(400, "Invalid runtime settings value");
  }
  if (!value) return;
  if (spec.type === "boolean" && !["true", "false"].includes(value)) {
    throw new RuntimeSettingsError(400, "Invalid boolean setting");
  }
  if (
    spec.type === "integer" &&
    (!/^\d+$/.test(value) ||
      !Number.isSafeInteger(Number(value)) ||
      Number(value) < (spec.min ?? 0) ||
      Number(value) > (spec.max ?? 1e9))
  ) {
    throw new RuntimeSettingsError(400, "Runtime setting outside allowed range");
  }
  if (spec.type === "url") {
    try {
      const url = new URL(value);
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.hash
      ) {
        throw new Error();
      }
    } catch {
      throw new RuntimeSettingsError(
        400,
        "Runtime URL must use HTTPS without credentials",
      );
    }
  }
  if (spec.type === "json") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (!parsed || typeof parsed !== "object") throw new Error();
    } catch {
      throw new RuntimeSettingsError(400, "Invalid JSON setting");
    }
  }
  if (key === "EMAIL_REMINDER_DISPLAY_ZONE") {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value });
    } catch {
      throw new RuntimeSettingsError(400, "Invalid timezone setting");
    }
  }
  if (key === "ALIPAY_ENVIRONMENT" && !["production", "sandbox"].includes(value)) {
    throw new RuntimeSettingsError(400, "Invalid payment environment");
  }
  if (
    key === "WECHAT_MINIAPP_ENV_VERSION" &&
    !["release", "trial", "develop"].includes(value)
  ) {
    throw new RuntimeSettingsError(400, "Invalid miniapp environment");
  }
  if (
    key === "BLOG_HTML_PREVIEW_STORAGE_MODE" &&
    !["oss", "local-inline"].includes(value)
  ) {
    throw new RuntimeSettingsError(400, "Invalid preview storage mode");
  }
  if (key === "BLOG_HTML_PREVIEW_PAGE_URL_PATTERN" && !value.includes("%s")) {
    throw new RuntimeSettingsError(400, "Preview URL pattern must include %s");
  }
}

class RuntimeSettingsService {
  private readonly repository: SettingsRepository;
  private readonly owner: AnySettingsOwner;
  private readonly env: RuntimeSettingsEnvironment;
  constructor(
    repository: SettingsRepository,
    owner: AnySettingsOwner,
    env: RuntimeSettingsEnvironment,
  ) {
    this.repository = repository;
    this.owner = owner;
    this.env = env;
  }
  private async keyBytes(): Promise<Uint8Array | null> {
    const encoded = await resolveEncryptionKeyBase64(this.env, this.owner);
    if (!encoded) return null;
    try {
      const bytes = decode(encoded);
      return bytes.length === 32 ? bytes : null;
    } catch {
      return null;
    }
  }
  private async key() {
    const bytes = await this.keyBytes();
    if (!bytes)
      throw new RuntimeSettingsError(
        503,
        "Runtime settings encryption is unavailable",
      );
    return crypto.subtle.importKey(
      "raw",
      bytes.buffer as ArrayBuffer,
      "AES-GCM",
      false,
      ["encrypt", "decrypt"],
    );
  }
  private async decryptBlob(
    encryptedValues: string | null | undefined,
    aadLabel: string,
  ): Promise<Record<string, string>> {
    if (!encryptedValues) return {};
    const specs = fieldsFor(this.owner);
    try {
      const [version, iv, data, extra] = encryptedValues.split(".");
      if (version !== "v1" || extra) throw new Error();
      const plain = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: decode(iv).buffer as ArrayBuffer,
          additionalData: new TextEncoder().encode(aadLabel),
        },
        await this.key(),
        decode(data).buffer as ArrayBuffer,
      );
      const values = JSON.parse(new TextDecoder().decode(plain)) as Record<
        string,
        string
      >;
      if (!values || typeof values !== "object" || Array.isArray(values))
        throw new Error();
      // 字段下线后旧密文仍会带着它的键；只读当前目录内的字段，其余随下次保存自然清除。
      const current: Record<string, string> = {};
      for (const [key, value] of Object.entries(values)) {
        if (typeof value !== "string") throw new Error();
        if (specs.some((f) => f.key === key)) current[key] = value;
      }
      return current;
    } catch {
      throw new RuntimeSettingsError(
        503,
        "Runtime settings could not be decrypted",
      );
    }
  }
  private async read(row: SettingsRow | null): Promise<Record<string, string>> {
    if (!row) return {};
    return this.decryptBlob(row.encrypted_values, `runtime:${this.owner}:v1`);
  }
  private async readShared(
    row: SharedSettingsRow | null,
  ): Promise<Record<string, string>> {
    if (!row) return {};
    return this.decryptBlob(
      row.encrypted_values,
      `runtime-shared:${this.owner}:v1`,
    );
  }
  async resolvedLayers(): Promise<{
    overrides: Record<string, string>;
    shared: Record<string, string>;
  }> {
    const [row, sharedRow] = await Promise.all([
      this.repository.find(),
      this.repository.findShared(),
    ]);
    const [overrides, shared] = await Promise.all([
      this.read(row),
      this.readShared(sharedRow),
    ]);
    return { overrides, shared };
  }
  async seal(values: Record<string, string>) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: new TextEncoder().encode(`runtime:${this.owner}:v1`),
      },
      await this.key(),
      new TextEncoder().encode(JSON.stringify(values)),
    );
    return `v1.${encode(iv)}.${encode(new Uint8Array(cipher))}`;
  }
  async snapshot() {
    // Bind revision and values to the same D1 read, including during concurrent publication.
    const row = await this.repository.find();
    return { revision: row?.revision ?? 0, updatedAt: row?.updated_at ?? null, values: await this.read(row) };
  }
  async overrides() {
    return this.read(await this.repository.find());
  }
  async revealSecret(key: string): Promise<{ key: string; value: string }> {
    if (!isRuntimeEnabled(this.env))
      throw new RuntimeSettingsError(503, "Runtime settings are not enabled");
    const spec = fieldsFor(this.owner).find((f) => f.key === key && f.type === "secret");
    if (!spec)
      throw new RuntimeSettingsError(400, "Invalid secret setting key");
    const [row, sharedRow] = await Promise.all([
      this.repository.find(),
      this.repository.findShared(),
    ]);
    const [values, sharedValues] = await Promise.all([
      this.read(row),
      this.readShared(sharedRow),
    ]);
    const localStorage = storageConnectionIsLocal(values);
    const canInheritShared = !(
      localStorage && storageConnectionKeys.some((k) => k === key)
    );
    const rawEnv = this.env as unknown as Record<string, unknown>;
    const envValue = typeof rawEnv[key] === "string" ? (rawEnv[key] as string) : "";
    const resolved =
      (Object.hasOwn(values, key) && values[key] !== "" ? values[key] : undefined) ??
      (canInheritShared && Object.hasOwn(sharedValues, key) && sharedValues[key] !== ""
        ? sharedValues[key]
        : undefined) ??
      (envValue !== "" ? envValue : undefined);
    if (!resolved)
      throw new RuntimeSettingsError(404, "Secret is not configured");
    return { key, value: resolved };
  }
  async view(section?: SettingsSectionFilter) {
    const [row, sharedRow, ready] = await Promise.all([
      this.repository.find(),
      this.repository.findShared(),
      this.keyBytes(),
    ]);
    const [values, sharedValues] = await Promise.all([
      this.read(row),
      this.readShared(sharedRow),
    ]);
    const specs = fieldsFor(this.owner);
    const localStorage = storageConnectionIsLocal(values);
    return {
      owner: this.owner,
      enabled: isRuntimeEnabled(this.env),
      encryptionReady: !!ready,
      revision: row?.revision ?? 0,
      sharedRevision: sharedRow?.shared_revision ?? 0,
      sharedSyncedAt: sharedRow?.synced_at ?? null,
      updatedAt: row?.updated_at ?? null,
      updatedBy: row?.updated_by ?? null,
      ...(specs.some(f => f.key === "STORAGE_SERVICE_URL") ? {
        storageConnection: {
          mode: localStorage ? "local" : "shared",
          sharedConfigured: storageConnectionKeys.every(key => !!sharedValues[key]),
        },
      } : {}),
      fields: specs.filter((f) => !section || section === "all" || settingsSection(f.key) === section).map((f) => {
        const managed = Object.hasOwn(values, f.key);
        const inherited = !managed && !(localStorage && storageConnectionKeys.some(key => key === f.key)) && Object.hasOwn(sharedValues, f.key);
        const rawValue = managed ? values[f.key] : inherited ? sharedValues[f.key] : unconfiguredValue(f);
        const value = f.type === "boolean" ? String(rawValue === "true") : rawValue;
        const source = managed ? "admin" : inherited ? "shared" : "unconfigured";
        return {
          ...f,
          section: settingsSection(f.key),
          value: f.type === "secret" ? "" : value,
          ...(f.type === "secret" ? { maskedValue: maskSecret(value) } : {}),
          configured: (managed || inherited) && !!value,
          source,
        };
      }),
    };
  }
  async save(input: Record<string, unknown>, operator: number, section?: SettingsSectionFilter) {
    if (!isRuntimeEnabled(this.env))
      throw new RuntimeSettingsError(503, "Runtime settings are not enabled");
    if (
      Object.keys(input).some(
        (k) => !["revision", "values", "reset"].includes(k),
      ) ||
      !Number.isSafeInteger(input.revision) ||
      Number(input.revision) < 0 ||
      !input.values ||
      typeof input.values !== "object" ||
      Array.isArray(input.values) ||
      !Array.isArray(input.reset)
    )
      throw new RuntimeSettingsError(400, "Invalid runtime settings");
    const specs = fieldsFor(this.owner);
    const row = await this.repository.find();
    if ((row?.revision ?? 0) !== input.revision)
      throw new RuntimeSettingsError(
        409,
        "Runtime settings changed; refresh before saving",
      );
    const values = await this.read(row),
      changes = input.values as Record<string, unknown>,
      keys = [...Object.keys(changes), ...input.reset];
    if (
      !keys.length ||
      keys.some(
        (k) =>
          typeof k !== "string" || !specs.some((f) => f.key === k && (!section || section === "all" || settingsSection(f.key) === section)),
      ) ||
      new Set(keys).size !== keys.length
    )
      throw new RuntimeSettingsError(400, "Invalid runtime settings fields");
    for (const [key, value] of Object.entries(changes)) {
      const spec = specs.find((f) => f.key === key)!;
      if (typeof value !== "string")
        throw new RuntimeSettingsError(400, "Invalid runtime settings value");
      validateFieldValue(key, value, spec);
      values[key] = value;
    }
    for (const key of input.reset as string[]) delete values[key];
    if (new TextEncoder().encode(JSON.stringify(values)).byteLength > 60000)
      throw new RuntimeSettingsError(
        400,
        "Runtime settings exceed the size limit",
      );
    const encrypted = await this.seal(values);
    if (
      !(await this.repository.save(
        Number(input.revision),
        encrypted,
        operator,
        keys as string[],
      ))
    )
      throw new RuntimeSettingsError(
        409,
        "Runtime settings changed; refresh before saving",
      );
    clearIsolateCache(this.env.DB);
    return this.view(section);
  }
  async bootstrap(
    defaults: Record<string, unknown>,
    operator: number,
    mergeCsvKeys: Record<string, string[]> = {},
  ) {
    if (!isRuntimeEnabled(this.env))
      throw new RuntimeSettingsError(503, "Runtime settings are not enabled");
    const specs = fieldsFor(this.owner);
    const rawEnv = this.env as unknown as Record<string, unknown>;
    const [row, sharedRow] = await Promise.all([
      this.repository.find(),
      this.repository.findShared(),
    ]);
    const [values, sharedValues] = await Promise.all([
      this.read(row),
      this.readShared(sharedRow),
    ]);
    const appliedKeys: string[] = [];

    for (const spec of specs) {
      const csvMergeItems = mergeCsvKeys[spec.key];
      if (csvMergeItems?.length) {
        const currentCsv = values[spec.key] ?? "";
        const envCsv = typeof rawEnv[spec.key] === "string" ? (rawEnv[spec.key] as string) : "";
        const defaultCsv = typeof defaults[spec.key] === "string" ? (defaults[spec.key] as string) : "";
        const merged = [
          ...new Set(
            [currentCsv, envCsv, defaultCsv, ...csvMergeItems]
              .flatMap((part) => part.split(","))
              .map((item) => item.trim())
              .filter(Boolean),
          ),
        ].join(",");
        if (merged && merged !== currentCsv) {
          try {
            validateFieldValue(spec.key, merged, spec);
            values[spec.key] = merged;
            appliedKeys.push(spec.key);
          } catch {
            // Skip invalid candidate without aborting remaining fields.
          }
        }
        continue;
      }

      if (Object.hasOwn(values, spec.key) && values[spec.key] !== "") continue;
      const localStorage = storageConnectionIsLocal(values);
      const canInheritShared = !(
        localStorage && storageConnectionKeys.some((key) => key === spec.key)
      );
      if (
        canInheritShared &&
        Object.hasOwn(sharedValues, spec.key) &&
        sharedValues[spec.key] !== ""
      ) {
        continue;
      }

      const envCandidate =
        typeof rawEnv[spec.key] === "string" && (rawEnv[spec.key] as string).trim()
          ? (rawEnv[spec.key] as string).trim()
          : undefined;
      const defaultCandidate =
        typeof defaults[spec.key] === "string" && (defaults[spec.key] as string).trim()
          ? (defaults[spec.key] as string).trim()
          : undefined;

      for (const candidate of [envCandidate, defaultCandidate]) {
        if (!candidate) continue;
        try {
          validateFieldValue(spec.key, candidate, spec);
          values[spec.key] = candidate;
          appliedKeys.push(spec.key);
          break;
        } catch {
          // Try fallback default if legacy env value failed validation.
        }
      }
    }

    if (appliedKeys.length === 0) {
      return {
        owner: this.owner,
        revision: row?.revision ?? 0,
        appliedKeys: [] as string[],
      };
    }

    if (new TextEncoder().encode(JSON.stringify(values)).byteLength > 60000) {
      throw new RuntimeSettingsError(400, "Runtime settings exceed the size limit");
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: new TextEncoder().encode(`runtime:${this.owner}:v1`),
      },
      await this.key(),
      new TextEncoder().encode(JSON.stringify(values)),
    );
    const currentRevision = row?.revision ?? 0;
    if (
      !(await this.repository.save(
        currentRevision,
        `v1.${encode(iv)}.${encode(new Uint8Array(cipher))}`,
        operator,
        appliedKeys,
      ))
    ) {
      throw new RuntimeSettingsError(409, "Runtime settings changed; retry bootstrap");
    }
    clearIsolateCache(this.env.DB);
    return {
      owner: this.owner,
      revision: currentRevision + 1,
      appliedKeys,
    };
  }
  async applySharedPush(
    sharedRevision: number,
    incoming: Record<string, unknown>,
  ) {
    if (!isRuntimeEnabled(this.env))
      throw new RuntimeSettingsError(503, "Runtime settings are not enabled");
    if (!Number.isSafeInteger(sharedRevision) || sharedRevision < 0)
      throw new RuntimeSettingsError(400, "Invalid shared settings revision");
    const specs = fieldsFor(this.owner);
    const filtered: Record<string, string> = {};
    for (const [key, value] of Object.entries(incoming)) {
      const spec = specs.find((f) => f.key === key);
      if (!spec) continue;
      if (typeof value !== "string")
        throw new RuntimeSettingsError(400, "Invalid runtime settings value");
      validateFieldValue(key, value, spec);
      filtered[key] = value;
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: new TextEncoder().encode(
          `runtime-shared:${this.owner}:v1`,
        ),
      },
      await this.key(),
      new TextEncoder().encode(JSON.stringify(filtered)),
    );
    const written = await this.repository.saveShared(
      sharedRevision,
      `v1.${encode(iv)}.${encode(new Uint8Array(cipher))}`,
    );
    if (!written) {
      const active = await this.repository.findShared();
      if (active?.shared_revision !== sharedRevision) {
        throw new RuntimeSettingsError(409, "A newer shared settings revision is already active");
      }
      const previous = await this.readShared(active);
      if (Object.keys(previous).length !== Object.keys(filtered).length ||
          Object.keys(filtered).some(key => previous[key] !== filtered[key])) {
        throw new RuntimeSettingsError(409, "Shared settings revision has different values");
      }
    }
    clearIsolateCache(this.env.DB);
    return {
      synced: true,
      owner: this.owner,
      sharedRevision,
      appliedKeys: Object.keys(filtered),
    };
  }
}

const PURPOSE_KEYS_BY_OWNER: Partial<
  Record<SettingsOwner, ReadonlyArray<[string, string]>>
> = {
  core: [
    ["MODEL_PROVIDER_ENCRYPTION_KEY", "core:model-provider:v1"],
    ["WECHAT_CREDENTIAL_ENCRYPTION_KEY", "core:wechat-credential:v1"],
    ["AUTH_REFRESH_ENCRYPTION_KEY", "core:auth-refresh:v1"],
  ],
  agent: [
    ["AGENT_MCP_CREDENTIAL_ENCRYPTION_KEY", "agent:mcp-credential:v1"],
    ["AGENT_PLUGIN_CREDENTIAL_ENCRYPTION_KEY", "agent:plugin-credential:v1"],
    ["AGENT_WEB_CREDENTIAL_ENCRYPTION_KEY", "agent:web-credential:v1"],
  ],
  payment: [
    ["PAYMENT_SETTINGS_ENCRYPTION_KEY", "payment:settings:v1"],
  ],
  "platform-integration": [
    ["PLATFORM_CREDENTIAL_ENCRYPTION_KEY", "platform:credential:v1"],
    ["MAIL_CREDENTIAL_ENCRYPTION_KEY", "platform:mail-credential:v1"],
  ],
};

const OUTGOING_SERVICE_TOKEN_TARGETS: ReadonlyArray<[string, string]> = [
  ["CORE_SERVICE_TOKEN", "core"],
  ["AGENT_SERVICE_TOKEN", "agent"],
  ["PAYMENT_SERVICE_TOKEN", "payment"],
  ["PLATFORM_INTEGRATION_SERVICE_TOKEN", "platform-integration"],
  ["CONTENT_AUTOMATION_SERVICE_TOKEN", "content-automation"],
  ["BLOGHTML_PREVIEW_SERVICE_TOKEN", "bloghtml-preview"],
  ["SMS_SERVICE_TOKEN", "sms"],
];

/** Populates missing domain encryption keys and outgoing service tokens from MASTER_ENCRYPTION_KEY / CLUSTER_INTERNAL_SECRET without mutating env. */
export async function resolveBootstrapEnvironment<
  E extends RuntimeSettingsEnvironment,
>(env: E, owner: SettingsOwner): Promise<E> {
  const record = env as unknown as Record<string, unknown>;
  let cloned: Record<string, unknown> | null = null;
  const ensureClone = () => {
    if (!cloned) cloned = { ...record };
    return cloned;
  };

  if (env.MASTER_ENCRYPTION_KEY) {
    for (const [envKey, purpose] of PURPOSE_KEYS_BY_OWNER[owner] ?? []) {
      if (!record[envKey]) {
        const derived = await deriveMasterSubkey(env.MASTER_ENCRYPTION_KEY, purpose);
        if (derived) ensureClone()[envKey] = derived;
      }
    }
  }
  for (const [tokenKey, target] of OUTGOING_SERVICE_TOKEN_TARGETS) {
    const binding = tokenKey.slice(0, -"_TOKEN".length);
    if (record[binding] && !record[binding + "_URL"]) {
      ensureClone()[binding + "_URL"] = "https://" + target + ".internal";
    }
  }
  if (env.CLUSTER_INTERNAL_SECRET) {
    for (const [tokenKey, targetService] of OUTGOING_SERVICE_TOKEN_TARGETS) {
      if (targetService === owner) continue;
      if (!record[tokenKey]) {
        const signed = await resolveOutgoingServiceToken(
          undefined,
          env.CLUSTER_INTERNAL_SECRET,
          targetService,
        );
        if (signed) ensureClone()[tokenKey] = signed;
      }
    }
  }
  return (cloned ?? env) as E;
}

const service = (env: RuntimeSettingsEnvironment, owner: SettingsOwner) => {
  if (!env.DB)
    throw new RuntimeSettingsError(
      503,
      "Runtime settings database is unavailable",
    );
  return new RuntimeSettingsService(new D1SettingsMapper(env.DB), owner, env);
};

export const clusterService = (
  env: RuntimeSettingsEnvironment,
  scope: ControlPlaneOwner,
) => {
  if (!env.DB)
    throw new RuntimeSettingsError(
      503,
      "Runtime settings database is unavailable",
    );
  return new RuntimeSettingsService(
    new D1ClusterSettingsMapper(env.DB, scope),
    scope,
    env,
  );
};

/** Only persisted administration values may populate editable business fields. */
function unconfiguredValue(spec: Field): string {
  if (spec.defaultValue !== undefined) return spec.defaultValue;
  return spec.type === "boolean" ? "false" : "";
}

function withoutDeploymentSettings<E extends RuntimeSettingsEnvironment>(env: E, owner: SettingsOwner): E {
  return Object.assign({ ...env }, Object.fromEntries(fieldsFor(owner).map(spec => [spec.key, unconfiguredValue(spec)]))) as E;
}

function applyManagedSettings<E extends RuntimeSettingsEnvironment>(env: E, owner: SettingsOwner, shared: Record<string, string>, overrides: Record<string, string>): E {
  const result = Object.assign({ ...env }, shared, overrides) as Record<string, unknown>;
  if (storageConnectionIsLocal(overrides)) {
    for (const key of storageConnectionKeys) result[key] = overrides[key] ?? "";
  }
  for (const spec of fieldsFor(owner)) {
    if (spec.type === "boolean") result[spec.key] = String(result[spec.key] === "true");
  }
  return result as E;
}

/** Uses a 30s per-isolate cache invalidated immediately on writes; never mutates the shared Worker env. */
export async function resolveRuntimeSettings<
  E extends RuntimeSettingsEnvironment,
>(env: E, owner: SettingsOwner): Promise<E> {
  const baseEnv = withoutDeploymentSettings(await resolveBootstrapEnvironment(env, owner), owner);
  if (!isRuntimeEnabled(baseEnv)) return baseEnv;
  if (!baseEnv.DB)
    throw new RuntimeSettingsError(
      503,
      "Runtime settings database is unavailable",
    );

  const keyFingerprint = `${baseEnv.RUNTIME_SETTINGS_ENCRYPTION_KEY ?? ""}|${baseEnv.MASTER_ENCRYPTION_KEY ?? ""}|${owner}`;
  const now = Date.now();
  let dbMap = isolateSettingsCache.get(baseEnv.DB);
  const hit = dbMap?.get(keyFingerprint);
  if (hit && hit.expiresAt > now) {
    return applyManagedSettings(baseEnv, owner, hit.shared, hit.overrides);
  }

  const layers = await service(baseEnv, owner).resolvedLayers();
  if (!dbMap) {
    dbMap = new Map();
    isolateSettingsCache.set(baseEnv.DB, dbMap);
  }
  dbMap.set(keyFingerprint, {
    expiresAt: now + ISOLATE_CACHE_TTL_MS,
    overrides: layers.overrides,
    shared: layers.shared,
  });
  return applyManagedSettings(baseEnv, owner, layers.shared, layers.overrides);
}

async function readSettingsBody(request: Request): Promise<Record<string, unknown> | Response> {
  if (!request.body) return apiError(400, "Invalid runtime settings");
  const reader = request.body.getReader();
  let total = 0,
    text = "";
  const decoder = new TextDecoder();
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > 65536)
        return apiError(413, "Runtime settings payload is too large");
      text += decoder.decode(part.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  let input: unknown;
  try {
    input = JSON.parse(text + decoder.decode());
  } catch {
    return apiError(400, "Invalid runtime settings");
  }
  if (!input || typeof input !== "object" || Array.isArray(input))
    return apiError(400, "Invalid runtime settings");
  return input as Record<string, unknown>;
}

export async function handleRuntimeSettings(
  request: Request,
  env: RuntimeSettingsEnvironment,
  owner: SettingsOwner,
  authorize: () => Promise<number | Response> = async () =>
    projectedAdmin(request),
): Promise<Response | null> {
  const pathname = new URL(request.url).pathname;

  if (pathname === "/internal/admin/bootstrap-runtime-settings") {
    if (request.method !== "POST") return apiError(405, "Method not allowed");
    const payload = await readSettingsBody(request);
    if (payload instanceof Response) return payload;
    const defaults =
      payload.defaults && typeof payload.defaults === "object" && !Array.isArray(payload.defaults)
        ? (payload.defaults as Record<string, unknown>)
        : {};
    const mergeCsv =
      payload.mergeCsv && typeof payload.mergeCsv === "object" && !Array.isArray(payload.mergeCsv)
        ? Object.fromEntries(
            Object.entries(payload.mergeCsv as Record<string, unknown>).filter(
              (entry): entry is [string, string[]] =>
                Array.isArray(entry[1]) && entry[1].every((item) => typeof item === "string"),
            ),
          )
        : {};
    const operator =
      typeof payload.operator === "number" && Number.isSafeInteger(payload.operator)
        ? payload.operator
        : 0;
    try {
      return adminSuccess(await service(env, owner).bootstrap(defaults, operator, mergeCsv));
    } catch (error) {
      return error instanceof RuntimeSettingsError
        ? apiError(error.status, error.message)
        : apiError(503, "Runtime settings are unavailable");
    }
  }

  if (pathname === "/internal/admin/shared-runtime-settings") {
    if (request.method !== "PUT") return apiError(405, "Method not allowed");
    const payload = await readSettingsBody(request);
    if (payload instanceof Response) return payload;
    const values = payload.values;
    if (
      typeof payload.revision !== "number" ||
      !values ||
      typeof values !== "object" ||
      Array.isArray(values)
    ) {
      return apiError(400, "Invalid runtime settings");
    }
    try {
      return adminSuccess(
        await service(env, owner).applySharedPush(
          payload.revision,
          values as Record<string, unknown>,
        ),
      );
    } catch (error) {
      return error instanceof RuntimeSettingsError
        ? apiError(error.status, error.message)
        : apiError(503, "Runtime settings are unavailable");
    }
  }

  if (pathname === "/internal/admin/reveal-runtime-setting") {
    if (request.method !== "POST") return apiError(405, "Method not allowed");
    const payload = await readSettingsBody(request);
    if (payload instanceof Response) return payload;
    if (typeof payload.key !== "string" || !payload.key.trim()) {
      return apiError(400, "Invalid secret setting key");
    }
    try {
      return adminSuccess(await service(env, owner).revealSecret(payload.key.trim()));
    } catch (error) {
      return error instanceof RuntimeSettingsError
        ? apiError(error.status, error.message)
        : apiError(503, "Runtime settings are unavailable");
    }
  }

  const section = publicSection(pathname, owner);
  if (!section) return null;
  const admin = await authorize();
  if (admin instanceof Response) return admin;
  try {
    const settings = service(env, owner);
    if (request.method === "GET") return adminSuccess(await settings.view(section));
    if (request.method !== "PUT") return apiError(405, "Method not allowed");
    const input = await readSettingsBody(request);
    if (input instanceof Response) return input;
    return adminSuccess(await settings.save(input, admin, section));
  } catch (error) {
    return error instanceof RuntimeSettingsError
      ? apiError(error.status, error.message)
      : apiError(503, "Runtime settings are unavailable");
  }
}

export function isControlPlanePath(path: string): boolean {
  return /^\/api\/admin\/(?:runtime-settings\/(?:shared|gateway)|settings\/(?:shared|gateway)\/[a-z-]+)$/.test(path)
    || /^\/internal\/admin\/(?:cluster-settings\/(?:shared|gateway)(?:\/bootstrap)?|reveal-cluster-setting\/(?:shared|gateway))$/.test(path);
}

/** Cluster scopes use a single writer: embedded Core or the standalone configuration service. */
export async function handleControlPlaneSettings(
  request: Request,
  env: RuntimeSettingsEnvironment,
  authorize: () => Promise<number | Response>,
  replicateToCore = true,
): Promise<Response | null> {
  const pathname = new URL(request.url).pathname;

  const bootstrapClusterMatch = pathname.match(
    /^\/internal\/admin\/cluster-settings\/(shared|gateway)\/bootstrap$/,
  );
  if (bootstrapClusterMatch) {
    if (request.method !== "POST") return apiError(405, "Method not allowed");
    const scope = bootstrapClusterMatch[1] as ControlPlaneOwner;
    const payload = await readSettingsBody(request);
    if (payload instanceof Response) return payload;
    const defaults =
      payload.defaults && typeof payload.defaults === "object" && !Array.isArray(payload.defaults)
        ? (payload.defaults as Record<string, unknown>)
        : {};
    const mergeCsv =
      payload.mergeCsv && typeof payload.mergeCsv === "object" && !Array.isArray(payload.mergeCsv)
        ? Object.fromEntries(
            Object.entries(payload.mergeCsv as Record<string, unknown>).filter(
              (entry): entry is [string, string[]] =>
                Array.isArray(entry[1]) && entry[1].every((item) => typeof item === "string"),
            ),
          )
        : {};
    const operator =
      typeof payload.operator === "number" && Number.isSafeInteger(payload.operator)
        ? payload.operator
        : 0;
    try {
      const settings = clusterService(env, scope);
      const result = await settings.bootstrap(defaults, operator, mergeCsv);
      const rawValues = await settings.overrides();
      if (scope === "shared" && replicateToCore) {
        await service(env, "core").applySharedPush(result.revision, rawValues);
      }
      return adminSuccess({ ...result, values: rawValues });
    } catch (error) {
      return error instanceof RuntimeSettingsError
        ? apiError(error.status, error.message)
        : apiError(503, "Runtime settings are unavailable");
    }
  }

  const revealMatch = pathname.match(
    /^\/internal\/admin\/reveal-cluster-setting\/(shared|gateway)$/,
  );
  if (revealMatch) {
    if (request.method !== "POST") return apiError(405, "Method not allowed");
    const scope = revealMatch[1] as ControlPlaneOwner;
    const payload = await readSettingsBody(request);
    if (payload instanceof Response) return payload;
    if (typeof payload.key !== "string" || !payload.key.trim()) {
      return apiError(400, "Invalid secret setting key");
    }
    try {
      return adminSuccess(await clusterService(env, scope).revealSecret(payload.key.trim()));
    } catch (error) {
      return error instanceof RuntimeSettingsError
        ? apiError(error.status, error.message)
        : apiError(503, "Runtime settings are unavailable");
    }
  }

  const internalMatch = pathname.match(
    /^\/internal\/admin\/cluster-settings\/(shared|gateway)$/,
  );
  if (internalMatch) {
    const scope = internalMatch[1] as ControlPlaneOwner;
    try {
      const settings = clusterService(env, scope);
      if (request.method === "GET") {
        if (!isRuntimeEnabled(env)) {
          return adminSuccess({
            scope,
            enabled: false,
            revision: 0,
            values: {},
          });
        }
        return adminSuccess({ scope, enabled: true, ...await settings.snapshot() });
      }
      if (request.method === "PUT" && scope === "gateway") {
        const input = await readSettingsBody(request);
        if (input instanceof Response) return input;
        const operator =
          typeof input.operator === "number" && Number.isSafeInteger(input.operator)
            ? input.operator
            : 0;
        const { operator: _ignored, ...savePayload } = input;
        const saved = await settings.save(savePayload, operator);
        const values = await settings.overrides();
        return adminSuccess({ ...saved, rawValues: values });
      }
      return apiError(405, "Method not allowed");
    } catch (error) {
      return error instanceof RuntimeSettingsError
        ? apiError(error.status, error.message)
        : apiError(503, "Runtime settings are unavailable");
    }
  }

  const adminMatch = pathname.match(/^\/api\/admin\/(?:runtime-settings|settings)\/(shared|gateway)(?:\/[^/]+)?$/);
  if (!adminMatch) return null;
  const scope = adminMatch[1] as ControlPlaneOwner;
  const section = publicSection(pathname, scope);
  if (!section) return null;
  const admin = await authorize();
  if (admin instanceof Response) return admin;
  try {
    const settings = clusterService(env, scope);
    if (request.method === "GET") return adminSuccess(await settings.view(section));
    if (request.method !== "PUT") return apiError(405, "Method not allowed");
    const input = await readSettingsBody(request);
    if (input instanceof Response) return input;
    const saved = await settings.save(input, admin, section);
    if (scope === "shared") {
      const sharedValues = await settings.overrides();
      if (replicateToCore && isRuntimeEnabled(env)) {
        await service(env, "core").applySharedPush(saved.revision, sharedValues);
      }
      return adminSuccess({ ...saved, _fanoutValues: sharedValues });
    }
    return adminSuccess(saved);
  } catch (error) {
    return error instanceof RuntimeSettingsError
      ? apiError(error.status, error.message)
      : apiError(503, "Runtime settings are unavailable");
  }
}
