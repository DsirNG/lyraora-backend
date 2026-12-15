import { maskSecret } from "@dinqor/worker-runtime";
import { WEB_RESEARCH_BUDGET } from "./agent-web-research-service.js";
import type {
  AgentWebSearchKeyRecord,
  AgentWebSettingsRepository,
} from "../interfaces/agent-web-settings-repository.js";
import {
  AgentWebResearchError,
  type AgentWebConsoleAccount,
  type AgentWebConsoleAccountFetchResult,
  type AgentWebProviderSource,
  type AgentWebProviderUsage,
  type AgentWebResearchEnvironment,
  type AgentWebResearchPort,
  type AgentWebSearchInput,
  type AgentWebUsageErrorCode,
  type AgentWebUsageFetchResult,
} from "../interfaces/agent-web-research-port.js";

export interface AgentWebSettingsEnvironment extends AgentWebResearchEnvironment {
  AGENT_WEB_CREDENTIAL_ENCRYPTION_KEY?: string;
  AGENT_MCP_CREDENTIAL_ENCRYPTION_KEY?: string;
}

export class AgentWebSettingsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export type KeyRouteStatus = "active" | "standby" | "threshold_reached" | "exhausted" | "disabled";

export type QuotaSyncStatus = "live" | "cached" | "unavailable";
export type QuotaSyncSource = "console_account" | "api_usage" | "cached" | "none";

export interface KeyQuotaSnapshot {
  currentPlan: string | null;
  limitScope: "key" | "account" | "unknown";
  used: number | null;
  remaining: number | null;
  limit: number | null;
  percentUsed: number | null;
  keyUsage: number | null;
  keyLimit: number | null;
  planUsage: number | null;
  planLimit: number | null;
  searchUsage: number | null;
  extractUsage: number | null;
  thresholdReached: boolean;
  exhausted: boolean;
  checkedAt: string | null;
  syncStatus: QuotaSyncStatus;
  syncSource: QuotaSyncSource;
  syncErrorCode: AgentWebUsageErrorCode | null;
  syncError: string | null;
  consoleAuthorized: boolean;
  consoleSessionExpired: boolean;
  consoleAccountEmail: string | null;
  consoleLastReset: string | null;
}

export interface AgentWebSearchKeyView {
  id: string;
  name: string;
  apiKeyHint: string | null;
  enabled: boolean;
  sortOrder: number;
  routeStatus: KeyRouteStatus;
  quota: KeyQuotaSnapshot;
  lastUsedAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

const DEFAULT_THRESHOLD = 90;
const MAX_KEYS = 20;
const MAX_CONSOLE_SESSION_LENGTH = 16_384;
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const decode = (text: string) => Uint8Array.from(atob(text), char => char.charCodeAt(0));

function extractEmailFromLabel(label: string | null | undefined): string | null {
  if (!label) return null;
  const match = label.match(/[A-Za-z0-9][A-Za-z0-9._%+-]*@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  return match ? match[0].toLowerCase() : null;
}

/** Extracts raw Tavily appSession token (or chunked appSession.0/.1 cookie string) from a bare token, Cookie header, or copied cURL command. */
function extractTavilyAppSession(rawInput: string): string {
  const cleaned = rawInput
    .replace(/\^\r?\n/g, "")
    .replace(/\^([&^"()|%])/g, "$1")
    .trim();
  if (!cleaned) return "";
  const chunkMatches = [...cleaned.matchAll(/(?:^|[;\s"'`])(appSession(?:\.\d+)?)=([A-Za-z0-9._~+%/-]+=*)/g)];
  if (chunkMatches.length > 1) {
    const byName = new Map<string, string>();
    for (const m of chunkMatches) {
      byName.set(m[1]!, m[2]!);
    }
    const header = [...byName.entries()]
      .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
    if (header.length > MAX_CONSOLE_SESSION_LENGTH) {
      throw new AgentWebSettingsError(400, "无法识别有效的 Tavily appSession 凭据，请重新一键授权或粘贴完整 cURL");
    }
    return header;
  }
  const match = chunkMatches[0];
  const candidate = match ? (match[1] === "appSession" ? match[2]! : `${match[1]}=${match[2]}`) : cleaned;
  if (!candidate || candidate.length > MAX_CONSOLE_SESSION_LENGTH || /\s|[\u0000-\u001f\u007f;,]/.test(candidate)) {
    throw new AgentWebSettingsError(400, "无法识别有效的 Tavily appSession 凭据，请重新一键授权或粘贴完整 cURL");
  }
  return candidate;
}

function consoleAccountToProviderUsage(account: AgentWebConsoleAccount): AgentWebProviderUsage {
  const baseLimit = typeof account.limit === "number" ? account.limit : null;
  const addon = typeof account.addonLimit === "number" && account.addonLimit > 0 ? account.addonLimit : 0;
  const effectiveLimit = baseLimit !== null ? baseLimit + addon : null;
  return {
    currentPlan: account.currentPlan,
    planUsage: account.usage,
    planLimit: effectiveLimit,
    keyUsage: null,
    keyLimit: null,
    searchUsage: null,
    extractUsage: null,
    paygoUsage: account.paygoUsage,
    paygoLimit: account.paygoLimit,
  };
}

function normalizeThreshold(value: unknown, fallback = DEFAULT_THRESHOLD): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 10 || value > 100) {
    throw new AgentWebSettingsError(400, "自动切换阈值需为 10 至 100 之间的整数百分比");
  }
  return value;
}

async function queryProviderUsage(adapter: AgentWebResearchPort): Promise<AgentWebUsageFetchResult | null> {
  if (typeof adapter.fetchUsage === "function") {
    try {
      return await adapter.fetchUsage(AbortSignal.timeout(6_000));
    } catch {
      return {
        ok: false,
        usage: null,
        errorCode: "UPSTREAM_ERROR",
        errorMessage: "无法连接 Tavily 用量接口，请稍后重试",
      };
    }
  }
  if (typeof adapter.usage === "function") {
    try {
      const usage = await adapter.usage(AbortSignal.timeout(6_000));
      return usage
        ? { ok: true, usage }
        : {
          ok: false,
          usage: null,
          errorCode: "UPSTREAM_ERROR",
          errorMessage: "未能从 Tavily 用量接口获取数据",
        };
    } catch {
      return {
        ok: false,
        usage: null,
        errorCode: "UPSTREAM_ERROR",
        errorMessage: "无法连接 Tavily 用量接口，请稍后重试",
      };
    }
  }
  return null;
}

function computeQuota(
  live: AgentWebProviderUsage | null,
  record: Pick<
    AgentWebSearchKeyRecord,
    "cachedUsed" | "cachedLimit" | "cachedPlan" | "usageCheckedAt" | "encryptedConsoleSession" | "consoleAccountEmail" | "consoleLastReset"
  >,
  thresholdPercent: number,
  checkedNow: string | null,
  syncFailure: { errorCode?: AgentWebUsageErrorCode; errorMessage?: string } | null = null,
  options: {
    liveSource?: "console_account" | "api_usage";
    consoleSessionExpired?: boolean;
    consoleAccountEmail?: string | null;
    consoleLastReset?: string | null;
  } = {},
): KeyQuotaSnapshot {
  let limitScope: "key" | "account" | "unknown" = "unknown";
  let used: number | null = null;
  let limit: number | null = null;
  const currentPlan = live?.currentPlan ?? record.cachedPlan ?? null;
  const keyUsage = live?.keyUsage ?? null;
  const keyLimit = live?.keyLimit ?? null;
  const planUsage = live?.planUsage ?? null;
  const planLimit = live?.planLimit ?? null;
  const searchUsage = live?.searchUsage ?? null;
  const extractUsage = live?.extractUsage ?? null;

  let syncStatus: QuotaSyncStatus = "unavailable";
  let syncSource: QuotaSyncSource = "none";

  if (live) {
    syncStatus = "live";
    syncSource = options.liveSource ?? "api_usage";
    if (typeof keyLimit === "number" && keyLimit > 0) {
      limitScope = "key";
      limit = keyLimit;
      used = Math.max(0, keyUsage ?? 0);
    } else if (typeof planLimit === "number" && planLimit > 0) {
      limitScope = "account";
      limit = planLimit;
      used = Math.max(0, planUsage ?? 0, keyUsage ?? 0);
    } else {
      used = keyUsage ?? planUsage ?? null;
    }
  } else if (record.cachedLimit !== null || record.cachedUsed !== null) {
    syncStatus = "cached";
    syncSource = "cached";
    limit = record.cachedLimit;
    used = record.cachedUsed;
    if (limit !== null && limit > 0) limitScope = "account";
  }

  const remaining = limit !== null && used !== null ? Math.max(0, limit - used) : null;
  const percentUsed = limit !== null && limit > 0 && used !== null
    ? Math.min(100, Math.round((used / limit) * 1000) / 10)
    : null;
  const exhausted = limit !== null && limit > 0 && used !== null && used >= limit;
  const thresholdReached = percentUsed !== null && percentUsed >= thresholdPercent;
  const consoleAuthorized = Boolean(record.encryptedConsoleSession);

  return {
    currentPlan,
    limitScope,
    used,
    remaining,
    limit,
    percentUsed,
    keyUsage,
    keyLimit,
    planUsage,
    planLimit,
    searchUsage,
    extractUsage,
    thresholdReached,
    exhausted,
    checkedAt: checkedNow ?? record.usageCheckedAt ?? null,
    syncStatus,
    syncSource,
    syncErrorCode: live ? null : (syncFailure?.errorCode ?? null),
    syncError: live ? null : (syncFailure?.errorMessage ?? null),
    consoleAuthorized,
    consoleSessionExpired: Boolean(options.consoleSessionExpired),
    consoleAccountEmail: options.consoleAccountEmail ?? record.consoleAccountEmail ?? null,
    consoleLastReset: options.consoleLastReset ?? record.consoleLastReset ?? null,
  };
}

function shouldFailoverOnError(error: unknown): boolean {
  if (error instanceof AgentWebResearchError) {
    return error.code === "WEB_RATE_LIMITED"
      || error.code === "WEB_PROVIDER_UNAVAILABLE"
      || error.code === "WEB_TIMEOUT";
  }
  return true;
}

class PoolWebResearchPort implements AgentWebResearchPort {
  constructor(
    private readonly candidates: Array<{ id: string; port: AgentWebResearchPort }>,
    private readonly onOutcome: (id: string, succeeded: boolean, errorSummary?: string) => Promise<void>,
  ) {}

  async search(input: AgentWebSearchInput, signal: AbortSignal): Promise<AgentWebProviderSource[]> {
    return this.runWithFailover(port => port.search(input, signal), signal);
  }

  async read(url: string, signal: AbortSignal): Promise<AgentWebProviderSource> {
    return this.runWithFailover(port => port.read(url, signal), signal);
  }

  async images(input: AgentWebSearchInput, signal: AbortSignal) {
    return this.runWithFailover(async port => {
      if (!port.images) throw new AgentWebResearchError("WEB_PROVIDER_UNAVAILABLE", "图片搜索服务尚未配置");
      return port.images(input, signal);
    }, signal);
  }

  private async runWithFailover<T>(op: (port: AgentWebResearchPort) => Promise<T>, signal: AbortSignal): Promise<T> {
    let lastError: unknown;
    for (let index = 0; index < this.candidates.length; index += 1) {
      signal.throwIfAborted();
      const candidate = this.candidates[index]!;
      try {
        const result = await op(candidate.port);
        await this.onOutcome(candidate.id, true).catch(() => {});
        return result;
      } catch (error) {
        if (signal.aborted) throw error;
        lastError = error;
        const message = error instanceof Error ? error.message : "调用失败";
        if (shouldFailoverOnError(error)) {
          await this.onOutcome(candidate.id, false, message).catch(() => {});
          if (index + 1 < this.candidates.length) continue;
        }
        throw error;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new AgentWebResearchError("WEB_PROVIDER_UNAVAILABLE", "联网资料服务暂时不可用", true);
  }
}

/** Admin settings, write-only API key pool, threshold routing, and multi-key failover. */
export class AgentWebSettingsService {
  constructor(
    private readonly repository: AgentWebSettingsRepository,
    private readonly env: AgentWebSettingsEnvironment,
    private readonly provider: (key: string) => AgentWebResearchPort,
  ) {}

  private async loadEffectiveKeyRecords(row: Awaited<ReturnType<AgentWebSettingsRepository["find"]>>): Promise<AgentWebSearchKeyRecord[]> {
    const stored = this.repository.listKeys ? await this.repository.listKeys() : [];
    if (stored.length > 0) return stored;
    if (row?.encryptedApiKey) {
      const fallbackRecord: AgentWebSearchKeyRecord = {
        id: "default",
        name: "默认密钥",
        encryptedApiKey: row.encryptedApiKey,
        enabled: true,
        sortOrder: 0,
        cachedUsed: null,
        cachedLimit: null,
        cachedPlan: null,
        usageCheckedAt: null,
        lastUsedAt: null,
        lastError: null,
        updatedBy: 0,
        createdAt: row.updatedAt,
        updatedAt: row.updatedAt,
      };
      if (this.repository.upsertKey) {
        try {
          await this.repository.upsertKey({
            id: fallbackRecord.id,
            name: fallbackRecord.name,
            encryptedApiKey: fallbackRecord.encryptedApiKey,
            enabled: true,
            sortOrder: 0,
            updatedBy: 0,
          });
        } catch {
          // Keep in-memory projection when running against legacy single-table schemas.
        }
      }
      return [fallbackRecord];
    }
    return [];
  }

  async view() {
    const row = await this.repository.find();
    const thresholdPercent = row?.switchThresholdPercent ?? DEFAULT_THRESHOLD;
    const keyRecords = await this.loadEffectiveKeyRecords(row);
    const globalEnabled = row
      ? row.enabled
      : this.env.AGENT_WEB_SEARCH_ENABLED !== "false" && (keyRecords.length > 0 || !!this.env.TAVILY_API_KEY?.trim());

    const nowIso = new Date().toISOString();
    const evaluated = await Promise.all(keyRecords.map(async (item) => {
      let rawKey: string | null = null;
      try {
        rawKey = await this.decrypt(item.encryptedApiKey);
      } catch {
        rawKey = null;
      }
      let liveUsage: AgentWebProviderUsage | null = null;
      let liveSource: "console_account" | "api_usage" | undefined;
      let syncFailure: { errorCode?: AgentWebUsageErrorCode; errorMessage?: string } | null = null;
      let consoleSessionExpired = false;
      let consoleAccountEmail = item.consoleAccountEmail ?? null;
      let consoleLastReset = item.consoleLastReset ?? null;

      if (rawKey) {
        const adapter = this.provider(rawKey);
        // Prefer authorized Tavily console /api/account when bound so billing usage matches the console 1:1.
        if (item.encryptedConsoleSession && typeof adapter.fetchConsoleAccount === "function") {
          let rawSession: string | null = null;
          try {
            rawSession = await this.decrypt(item.encryptedConsoleSession);
          } catch {
            consoleSessionExpired = true;
            syncFailure = {
              errorCode: "SESSION_EXPIRED",
              errorMessage: "Tavily 控制台授权凭据无法读取，请重新授权",
            };
          }
          if (rawSession) {
            let consoleRes: AgentWebConsoleAccountFetchResult;
            try {
              consoleRes = await adapter.fetchConsoleAccount(rawSession, AbortSignal.timeout(8_000));
            } catch {
              consoleRes = {
                ok: false,
                account: null,
                errorCode: "UPSTREAM_ERROR",
                errorMessage: "无法连接 Tavily 控制台接口，请稍后重试",
              };
            }
            if (consoleRes.ok && consoleRes.account) {
              liveUsage = consoleAccountToProviderUsage(consoleRes.account);
              liveSource = "console_account";
              consoleAccountEmail = consoleRes.account.email ?? consoleAccountEmail;
              consoleLastReset = consoleRes.account.lastReset ?? consoleLastReset;
              if (this.repository.updateKeyConsoleSession && (
                consoleAccountEmail !== (item.consoleAccountEmail ?? null)
                || consoleLastReset !== (item.consoleLastReset ?? null)
              )) {
                await this.repository.updateKeyConsoleSession({
                  id: item.id,
                  encryptedConsoleSession: item.encryptedConsoleSession,
                  consoleAccountEmail,
                  consoleLastReset,
                  updatedBy: item.updatedBy,
                }).catch(() => {});
              }
            } else {
              consoleSessionExpired = consoleRes.errorCode === "SESSION_EXPIRED";
              syncFailure = { errorCode: consoleRes.errorCode, errorMessage: consoleRes.errorMessage };
            }
          }
        } else {
          const usageResult = await queryProviderUsage(adapter);
          liveUsage = usageResult?.ok ? usageResult.usage : null;
          liveSource = liveUsage ? "api_usage" : undefined;
          syncFailure = usageResult && !usageResult.ok
            ? { errorCode: usageResult.errorCode, errorMessage: usageResult.errorMessage }
            : null;
        }
      }

      const quota = computeQuota(liveUsage, item, thresholdPercent, liveUsage ? nowIso : null, syncFailure, {
        liveSource,
        consoleSessionExpired,
        consoleAccountEmail,
        consoleLastReset,
      });
      if (liveUsage && this.repository.updateKeyUsageSnapshot) {
        await this.repository.updateKeyUsageSnapshot({
          id: item.id,
          cachedUsed: quota.used,
          cachedLimit: quota.limit,
          cachedPlan: quota.currentPlan,
          usageCheckedAt: nowIso,
        });
      }
      return { item, rawKey, liveUsage, quota };
    }));

    // Determine active route key according to priority + threshold.
    let activeKeyId: string | null = null;
    if (globalEnabled) {
      const underThreshold = evaluated.find(entry => entry.item.enabled && entry.rawKey && !entry.quota.exhausted && !entry.quota.thresholdReached);
      const fallbackOverThreshold = evaluated.find(entry => entry.item.enabled && entry.rawKey && !entry.quota.exhausted);
      const lastResort = evaluated.find(entry => entry.item.enabled && entry.rawKey);
      activeKeyId = (underThreshold ?? fallbackOverThreshold ?? lastResort)?.item.id ?? null;
    }

    const keys: AgentWebSearchKeyView[] = evaluated.map(({ item, rawKey, quota }) => {
      let routeStatus: KeyRouteStatus = "standby";
      if (!item.enabled || !rawKey) routeStatus = "disabled";
      else if (item.id === activeKeyId) routeStatus = "active";
      else if (quota.exhausted) routeStatus = "exhausted";
      else if (quota.thresholdReached) routeStatus = "threshold_reached";
      return {
        id: item.id,
        name: item.name,
        apiKeyHint: maskSecret(rawKey),
        enabled: item.enabled,
        sortOrder: item.sortOrder,
        routeStatus,
        quota,
        lastUsedAt: item.lastUsedAt,
        lastError: item.lastError,
        updatedAt: item.updatedAt,
      };
    });

    // Env-only fallback when no DB row exists yet.
    let envRawKey: string | null = null;
    let envUsage: AgentWebProviderUsage | null = null;
    if (!row && keys.length === 0 && this.env.TAVILY_API_KEY?.trim()) {
      envRawKey = this.env.TAVILY_API_KEY.trim();
      const adapter = this.provider(envRawKey);
      const envResult = await queryProviderUsage(adapter);
      envUsage = envResult?.ok ? envResult.usage : null;
    }

    const enabledKeyViews = keys.filter(k => k.enabled);
    const keysWithQuota = enabledKeyViews.filter(k => k.quota.limit !== null && k.quota.used !== null);
    const liveSyncedKeys = enabledKeyViews.filter(k => k.quota.syncStatus === "live").length;
    const staleKeys = enabledKeyViews.filter(k => k.quota.syncStatus !== "live").length;
    const poolLimit = keysWithQuota.length > 0 ? keysWithQuota.reduce((sum, k) => sum + (k.quota.limit ?? 0), 0) : null;
    const poolUsed = keysWithQuota.length > 0 ? keysWithQuota.reduce((sum, k) => sum + (k.quota.used ?? 0), 0) : null;
    const poolRemaining = poolLimit !== null && poolUsed !== null ? Math.max(0, poolLimit - poolUsed) : null;
    const poolPercentUsed = poolLimit !== null && poolLimit > 0 && poolUsed !== null
      ? Math.min(100, Math.round((poolUsed / poolLimit) * 1000) / 10)
      : null;

    const activeEntry = evaluated.find(e => e.item.id === activeKeyId) ?? evaluated[0] ?? null;
    const primaryRawKey = activeEntry?.rawKey ?? envRawKey;
    const primaryUsage = activeEntry?.liveUsage ?? envUsage;
    const activeKeyView = keys.find(k => k.id === activeKeyId) ?? keys[0] ?? null;

    return {
      budgets: WEB_RESEARCH_BUDGET,
      provider: "tavily",
      consoleUrl: "https://app.tavily.com/home",
      enabled: globalEnabled,
      switchThresholdPercent: thresholdPercent,
      apiKeyConfigured: keys.length > 0 ? keys.some(k => !!k.apiKeyHint) : !!envRawKey,
      apiKeyHint: maskSecret(primaryRawKey),
      usage: primaryUsage,
      keys,
      poolSummary: {
        totalKeys: keys.length,
        enabledKeys: enabledKeyViews.length,
        liveSyncedKeys,
        staleKeys,
        activeKeyId: activeKeyView?.id ?? null,
        activeKeyName: activeKeyView?.name ?? null,
        used: poolUsed,
        remaining: poolRemaining,
        limit: poolLimit,
        percentUsed: poolPercentUsed,
      },
      encryptionReady: !!this.keyBytes(),
      source: row || keys.length > 0 || envRawKey ? "admin" : "unconfigured",
      updatedAt: row?.updatedAt ?? null,
    };
  }

  async save(value: unknown, adminId: number) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new AgentWebSettingsError(400, "搜索配置格式不正确");
    const input = value as Record<string, unknown>;
    const allowedKeys = ["enabled", "apiKey", "clearApiKey", "switchThresholdPercent"];
    if (typeof input.enabled !== "boolean"
      || Object.keys(input).some(key => !allowedKeys.includes(key))
      || (input.apiKey !== undefined && typeof input.apiKey !== "string")
      || (input.clearApiKey !== undefined && typeof input.clearApiKey !== "boolean")) {
      throw new AgentWebSettingsError(400, "搜索配置参数不合法");
    }
    const row = await this.repository.find();
    const switchThresholdPercent = normalizeThreshold(input.switchThresholdPercent, row?.switchThresholdPercent ?? DEFAULT_THRESHOLD);
    const key = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (key && (key.length > 1000 || /\s|[\u0000-\u001f\u007f]/.test(key))) throw new AgentWebSettingsError(400, "API Key 格式不正确");
    if (key && input.clearApiKey) throw new AgentWebSettingsError(400, "不能同时更新和清除 API Key");

    const existingPool = await this.loadEffectiveKeyRecords(row);
    let encryptedApiKey = row?.encryptedApiKey ?? null;
    if (input.clearApiKey) {
      encryptedApiKey = null;
      if (this.repository.deleteKey) {
        for (const item of existingPool) await this.repository.deleteKey(item.id);
      }
    } else if (key) {
      encryptedApiKey = await this.encrypt(key);
      if (this.repository.upsertKey) {
        const primary = existingPool[0];
        await this.repository.upsertKey({
          id: primary?.id ?? "default",
          name: primary?.name ?? "默认密钥",
          encryptedApiKey,
          enabled: true,
          sortOrder: primary?.sortOrder ?? 0,
          updatedBy: adminId,
        });
      }
    } else if (!row && existingPool.length === 0 && input.enabled && this.env.TAVILY_API_KEY?.trim()) {
      encryptedApiKey = await this.encrypt(this.env.TAVILY_API_KEY.trim());
    }

    const hasAnyEnabledKey = input.clearApiKey
      ? false
      : Boolean(encryptedApiKey) || existingPool.some(item => item.enabled);
    if (input.enabled && !hasAnyEnabledKey) {
      throw new AgentWebSettingsError(400, "启用联网搜索前请先添加并启用至少一个 API Key");
    }

    await this.repository.save({
      enabled: input.enabled,
      encryptedApiKey,
      switchThresholdPercent,
      updatedBy: adminId,
    });
    return this.view();
  }

  async createKey(value: unknown, adminId: number) {
    if (!this.repository.upsertKey || !this.repository.listKeys) {
      throw new AgentWebSettingsError(503, "密钥池存储尚未就绪");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new AgentWebSettingsError(400, "密钥参数格式不正确");
    }
    const input = value as Record<string, unknown>;
    if (Object.keys(input).some(k => !["name", "apiKey", "enabled", "sortOrder"].includes(k))) {
      throw new AgentWebSettingsError(400, "密钥参数不合法");
    }
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 60) throw new AgentWebSettingsError(400, "密钥名称需为 1 至 60 个字符");
    const rawKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (!rawKey || rawKey.length > 1000 || /\s|[\u0000-\u001f\u007f]/.test(rawKey)) {
      throw new AgentWebSettingsError(400, "API Key 格式不正确");
    }
    const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
    const row = await this.repository.find();
    const existing = await this.loadEffectiveKeyRecords(row);
    if (existing.length >= MAX_KEYS) {
      throw new AgentWebSettingsError(400, "最多可配置 20 个搜索密钥");
    }
    const defaultOrder = existing.length > 0 ? Math.max(...existing.map(item => item.sortOrder)) + 1 : 0;
    const sortOrder = typeof input.sortOrder === "number" && Number.isInteger(input.sortOrder) && input.sortOrder >= 0 && input.sortOrder <= 999
      ? input.sortOrder
      : defaultOrder;
    const encryptedApiKey = await this.encrypt(rawKey);
    const id = `key_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await this.repository.upsertKey({ id, name, encryptedApiKey, enabled, sortOrder, updatedBy: adminId });

    // Ensure singleton row exists and stays in sync.
    if (!row) {
      await this.repository.save({
        enabled: true,
        encryptedApiKey,
        switchThresholdPercent: DEFAULT_THRESHOLD,
        updatedBy: adminId,
      });
    } else if (!row.encryptedApiKey) {
      await this.repository.save({
        enabled: row.enabled,
        encryptedApiKey,
        switchThresholdPercent: row.switchThresholdPercent ?? DEFAULT_THRESHOLD,
        updatedBy: adminId,
      });
    }
    return this.view();
  }

  async updateKey(id: string, value: unknown, adminId: number) {
    if (!this.repository.upsertKey || !this.repository.findKeyById) {
      throw new AgentWebSettingsError(503, "密钥池存储尚未就绪");
    }
    if (!id || id.length > 64) throw new AgentWebSettingsError(400, "密钥标识不合法");
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new AgentWebSettingsError(400, "密钥参数格式不正确");
    }
    const row = await this.repository.find();
    await this.loadEffectiveKeyRecords(row);
    const existing = await this.repository.findKeyById(id);
    if (!existing) throw new AgentWebSettingsError(404, "指定的搜索密钥不存在");

    const input = value as Record<string, unknown>;
    if (Object.keys(input).some(k => !["name", "apiKey", "enabled", "sortOrder"].includes(k))) {
      throw new AgentWebSettingsError(400, "密钥参数不合法");
    }
    const name = input.name !== undefined
      ? (typeof input.name === "string" ? input.name.trim() : "")
      : existing.name;
    if (!name || name.length > 60) throw new AgentWebSettingsError(400, "密钥名称需为 1 至 60 个字符");

    let encryptedApiKey = existing.encryptedApiKey;
    if (input.apiKey !== undefined) {
      if (typeof input.apiKey !== "string") throw new AgentWebSettingsError(400, "API Key 格式不正确");
      const trimmed = input.apiKey.trim();
      if (trimmed) {
        if (trimmed.length > 1000 || /\s|[\u0000-\u001f\u007f]/.test(trimmed)) {
          throw new AgentWebSettingsError(400, "API Key 格式不正确");
        }
        encryptedApiKey = await this.encrypt(trimmed);
      }
    }

    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : existing.enabled;
    const sortOrder = input.sortOrder !== undefined
      ? (typeof input.sortOrder === "number" && Number.isInteger(input.sortOrder) && input.sortOrder >= 0 && input.sortOrder <= 999
        ? input.sortOrder
        : (() => { throw new AgentWebSettingsError(400, "密钥优先级需为 0 至 999 的整数"); })())
      : existing.sortOrder;

    await this.repository.upsertKey({
      id,
      name,
      encryptedApiKey,
      enabled,
      sortOrder,
      updatedBy: adminId,
    });
    return this.view();
  }

  async deleteKey(id: string, adminId: number) {
    if (!this.repository.deleteKey || !this.repository.listKeys) {
      throw new AgentWebSettingsError(503, "密钥池存储尚未就绪");
    }
    if (!id || id.length > 64) throw new AgentWebSettingsError(400, "密钥标识不合法");
    const row = await this.repository.find();
    await this.loadEffectiveKeyRecords(row);
    const removed = await this.repository.deleteKey(id);
    if (!removed) throw new AgentWebSettingsError(404, "指定的搜索密钥不存在");

    const remaining = await this.repository.listKeys();
    const enabledRemaining = remaining.filter(k => k.enabled);
    if (row) {
      await this.repository.save({
        enabled: enabledRemaining.length > 0 ? row.enabled : false,
        encryptedApiKey: remaining[0]?.encryptedApiKey ?? null,
        switchThresholdPercent: row.switchThresholdPercent ?? DEFAULT_THRESHOLD,
        updatedBy: adminId,
      });
    }
    return this.view();
  }

  /** Binds or clears an encrypted Tavily console appSession for 1:1 /api/account quota syncing. */
  async authorizeConsoleSession(id: string, value: unknown, adminId: number) {
    if (!this.repository.findKeyById || !this.repository.updateKeyConsoleSession) {
      throw new AgentWebSettingsError(503, "密钥池控制台授权存储尚未就绪");
    }
    if (!id || id.length > 64) throw new AgentWebSettingsError(400, "密钥标识不合法");
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new AgentWebSettingsError(400, "授权参数格式不正确");
    }
    const input = value as Record<string, unknown>;
    if (Object.keys(input).some(k => !["appSession", "curl", "clear"].includes(k))) {
      throw new AgentWebSettingsError(400, "授权参数不合法");
    }
    const row = await this.repository.find();
    const keyRecords = await this.loadEffectiveKeyRecords(row);
    const existing = await this.repository.findKeyById(id);
    if (!existing) throw new AgentWebSettingsError(404, "指定的搜索密钥不存在");

    if (input.clear === true) {
      await this.repository.updateKeyConsoleSession({
        id,
        encryptedConsoleSession: null,
        consoleAccountEmail: null,
        consoleLastReset: null,
        updatedBy: adminId,
      });
      return this.view();
    }

    const rawInput = typeof input.appSession === "string" && input.appSession.trim()
      ? input.appSession
      : (typeof input.curl === "string" ? input.curl : "");
    const appSession = extractTavilyAppSession(rawInput);
    if (!appSession) {
      throw new AgentWebSettingsError(400, "请先在浏览器登录 Tavily 后一键授权，或粘贴包含 appSession 的 cURL");
    }

    const rawKey = await this.decrypt(existing.encryptedApiKey);
    const adapter = this.provider(rawKey);
    if (typeof adapter.fetchConsoleAccount !== "function") {
      throw new AgentWebSettingsError(503, "当前搜索服务适配器不支持控制台用量同步");
    }
    const verify = await adapter.fetchConsoleAccount(appSession, AbortSignal.timeout(8_000));
    if (!verify.ok || !verify.account) {
      throw new AgentWebSettingsError(
        verify.errorCode === "SESSION_EXPIRED" ? 400 : 502,
        verify.errorMessage ?? "Tavily 控制台登录态校验失败，请重新登录 Tavily 后再试",
      );
    }

    const verifiedEmail = verify.account.email?.trim().toLowerCase() ?? "";
    if (verifiedEmail) {
      const normalizedLabel = existing.name?.toLowerCase() ?? "";
      const expectedEmail = extractEmailFromLabel(existing.name);
      if (expectedEmail && !normalizedLabel.includes(verifiedEmail) && expectedEmail !== verifiedEmail) {
        throw new AgentWebSettingsError(
          400,
          `当前浏览器登录的 Tavily 账号（${verify.account.email}）与该密钥名称中的邮箱（${expectedEmail}）不一致，请先在 Tavily 切换账号后再授权`,
        );
      }
      const conflicts = keyRecords.filter(
        (item) => item.id !== id && item.consoleAccountEmail?.trim().toLowerCase() === verifiedEmail,
      );
      for (const conflict of conflicts) {
        const conflictLabel = conflict.name?.toLowerCase() ?? "";
        const conflictExpectedEmail = extractEmailFromLabel(conflict.name);
        const conflictIsMisbound = Boolean(
          conflictExpectedEmail && !conflictLabel.includes(verifiedEmail) && conflictExpectedEmail !== verifiedEmail,
        );
        if (conflictIsMisbound) {
          // Auto-clear a previously mis-bound key so it returns to unauthorized and doesn't block the rightful key.
          await this.repository.updateKeyConsoleSession({
            id: conflict.id,
            encryptedConsoleSession: null,
            consoleAccountEmail: null,
            consoleLastReset: null,
            updatedBy: adminId,
          });
          continue;
        }
        throw new AgentWebSettingsError(
          409,
          `当前浏览器登录的 Tavily 账号（${verify.account.email}）已绑定到「${conflict.name}」，请先在 Tavily 切换为目标账号后再授权`,
        );
      }
    }

    const encryptedConsoleSession = await this.encrypt(appSession);
    const nowIso = new Date().toISOString();
    try {
      await this.repository.updateKeyConsoleSession({
        id,
        encryptedConsoleSession,
        consoleAccountEmail: verify.account.email,
        consoleLastReset: verify.account.lastReset,
        updatedBy: adminId,
      });
    } catch {
      throw new AgentWebSettingsError(503, "数据库尚未执行 0019 控制台会话迁移，请先执行 D1 迁移后重试");
    }

    const liveUsage = consoleAccountToProviderUsage(verify.account);
    const thresholdPercent = row?.switchThresholdPercent ?? DEFAULT_THRESHOLD;
    const quota = computeQuota(liveUsage, {
      ...existing,
      encryptedConsoleSession,
      consoleAccountEmail: verify.account.email,
      consoleLastReset: verify.account.lastReset,
    }, thresholdPercent, nowIso, null, {
      liveSource: "console_account",
      consoleAccountEmail: verify.account.email,
      consoleLastReset: verify.account.lastReset,
    });
    if (this.repository.updateKeyUsageSnapshot) {
      await this.repository.updateKeyUsageSnapshot({
        id,
        cachedUsed: quota.used,
        cachedLimit: quota.limit,
        cachedPlan: quota.currentPlan,
        usageCheckedAt: nowIso,
      });
    }
    return this.view();
  }

  async runtime(): Promise<{ apiKey?: string; allowNativeSearch: boolean }> {
    const resolved = await this.resolveOrderedPlaintextKeys();
    if (!resolved.enabled || resolved.keys.length === 0) {
      return { allowNativeSearch: false };
    }
    return { apiKey: resolved.keys[0]!.apiKey, allowNativeSearch: false };
  }

  async runtimeProvider(): Promise<{ provider?: AgentWebResearchPort; allowNativeSearch: boolean }> {
    const resolved = await this.resolveOrderedPlaintextKeys();
    if (!resolved.enabled || resolved.keys.length === 0) {
      return { allowNativeSearch: false };
    }
    const candidates = resolved.keys.map(entry => ({
      id: entry.id,
      port: this.provider(entry.apiKey),
    }));
    const pool = new PoolWebResearchPort(candidates, async (id, succeeded, errorSummary) => {
      if (this.repository.recordKeyCallOutcome) {
        await this.repository.recordKeyCallOutcome({
          id,
          succeeded,
          now: new Date().toISOString(),
          errorSummary,
        });
      }
    });
    return { provider: pool, allowNativeSearch: false };
  }

  private async resolveOrderedPlaintextKeys(): Promise<{
    enabled: boolean;
    keys: Array<{ id: string; name: string; apiKey: string }>;
  }> {
    const row = await this.repository.find();
    const threshold = row?.switchThresholdPercent ?? DEFAULT_THRESHOLD;
    const records = await this.loadEffectiveKeyRecords(row);

    // An explicit admin disable or key removal must never fall back to a paid provider.
    if (row) {
      if (!row.enabled) return { enabled: false, keys: [] };
      const enabledRecords = records.filter(item => item.enabled);
      if (enabledRecords.length === 0) return { enabled: false, keys: [] };

      const decrypted: Array<{ record: AgentWebSearchKeyRecord; apiKey: string; percentUsed: number | null; exhausted: boolean }> = [];
      for (const item of enabledRecords) {
        const apiKey = await this.decrypt(item.encryptedApiKey);
        const quota = computeQuota(null, item, threshold, null);
        decrypted.push({ record: item, apiKey, percentUsed: quota.percentUsed, exhausted: quota.exhausted });
      }

      const underThreshold = decrypted.filter(x => !x.exhausted && (x.percentUsed === null || x.percentUsed < threshold));
      const overThreshold = decrypted.filter(x => !x.exhausted && x.percentUsed !== null && x.percentUsed >= threshold);
      const exhaustedFallback = decrypted.filter(x => x.exhausted);
      const ordered = [...underThreshold, ...overThreshold, ...exhaustedFallback].map(x => ({
        id: x.record.id,
        name: x.record.name,
        apiKey: x.apiKey,
      }));
      return { enabled: true, keys: ordered };
    }

    if (this.env.AGENT_WEB_SEARCH_ENABLED === "false") return { enabled: false, keys: [] };
    const envKey = this.env.TAVILY_API_KEY?.trim();
    return envKey
      ? { enabled: true, keys: [{ id: "env", name: "环境变量密钥", apiKey: envKey }] }
      : { enabled: false, keys: [] };
  }

  async probe(signal: AbortSignal) {
    const { apiKey } = await this.runtime();
    if (!apiKey) throw new AgentWebSettingsError(400, "请先保存并启用联网搜索配置");
    return this.probeRawKey(apiKey, null, signal);
  }

  async probeKey(id: string, signal: AbortSignal) {
    if (!this.repository.findKeyById) throw new AgentWebSettingsError(503, "密钥池存储尚未就绪");
    const row = await this.repository.find();
    await this.loadEffectiveKeyRecords(row);
    const record = await this.repository.findKeyById(id);
    if (!record) throw new AgentWebSettingsError(404, "指定的搜索密钥不存在");
    const apiKey = await this.decrypt(record.encryptedApiKey);
    const threshold = row?.switchThresholdPercent ?? DEFAULT_THRESHOLD;
    const res = await this.probeRawKey(apiKey, { id: record.id, threshold, record }, signal);
    return { ...res, keyId: id, keyName: record.name };
  }

  private async probeRawKey(
    apiKey: string,
    snapshotMeta: { id: string; threshold: number; record: AgentWebSearchKeyRecord } | null,
    signal: AbortSignal,
  ) {
    const started = Date.now();
    const adapter = this.provider(apiKey);
    try {
      const results = await adapter.search({ query: "Tavily search API documentation", limit: 1 }, signal);
      const latencyMs = Date.now() - started;
      const nowIso = new Date().toISOString();
      let quota: KeyQuotaSnapshot | null = null;
      if (snapshotMeta) {
        if (this.repository.recordKeyCallOutcome) {
          await this.repository.recordKeyCallOutcome({ id: snapshotMeta.id, succeeded: true, now: nowIso });
        }
        if (snapshotMeta.record.encryptedConsoleSession && typeof adapter.fetchConsoleAccount === "function") {
          let rawSession: string | null = null;
          try {
            rawSession = await this.decrypt(snapshotMeta.record.encryptedConsoleSession);
          } catch {
            rawSession = null;
          }
          if (rawSession) {
            const consoleRes = await adapter.fetchConsoleAccount(rawSession, AbortSignal.timeout(8_000));
            const live = consoleRes.ok && consoleRes.account ? consoleAccountToProviderUsage(consoleRes.account) : null;
            const syncFailure = !consoleRes.ok
              ? { errorCode: consoleRes.errorCode, errorMessage: consoleRes.errorMessage }
              : null;
            quota = computeQuota(live, snapshotMeta.record, snapshotMeta.threshold, live ? nowIso : null, syncFailure, {
              liveSource: live ? "console_account" : undefined,
              consoleSessionExpired: consoleRes.errorCode === "SESSION_EXPIRED",
              consoleAccountEmail: consoleRes.account?.email ?? snapshotMeta.record.consoleAccountEmail ?? null,
              consoleLastReset: consoleRes.account?.lastReset ?? snapshotMeta.record.consoleLastReset ?? null,
            });
            if (live && this.repository.updateKeyUsageSnapshot) {
              await this.repository.updateKeyUsageSnapshot({
                id: snapshotMeta.id,
                cachedUsed: quota.used,
                cachedLimit: quota.limit,
                cachedPlan: quota.currentPlan,
                usageCheckedAt: nowIso,
              });
            }
          }
        } else {
          const usageResult = await queryProviderUsage(adapter);
          if (usageResult) {
            const live = usageResult.ok ? usageResult.usage : null;
            const syncFailure = !usageResult.ok
              ? { errorCode: usageResult.errorCode, errorMessage: usageResult.errorMessage }
              : null;
            quota = computeQuota(live, snapshotMeta.record, snapshotMeta.threshold, live ? nowIso : null, syncFailure, {
              liveSource: live ? "api_usage" : undefined,
            });
            if (live && this.repository.updateKeyUsageSnapshot) {
              await this.repository.updateKeyUsageSnapshot({
                id: snapshotMeta.id,
                cachedUsed: quota.used,
                cachedLimit: quota.limit,
                cachedPlan: quota.currentPlan,
                usageCheckedAt: nowIso,
              });
            }
          }
        }
      }
      return { ok: true, provider: "tavily", resultCount: results.length, latencyMs, ...(quota ? { quota } : {}) };
    } catch (error) {
      if (snapshotMeta && this.repository.recordKeyCallOutcome) {
        await this.repository.recordKeyCallOutcome({
          id: snapshotMeta.id,
          succeeded: false,
          now: new Date().toISOString(),
          errorSummary: error instanceof Error ? error.message : "连接测试失败",
        });
      }
      throw new AgentWebSettingsError(502, "搜索服务连接失败，请检查 API Key、账户额度或稍后重试");
    }
  }

  private keyBytes(): Uint8Array | null {
    try {
      const bytes = decode(this.env.AGENT_WEB_CREDENTIAL_ENCRYPTION_KEY ?? this.env.AGENT_MCP_CREDENTIAL_ENCRYPTION_KEY ?? "");
      return bytes.byteLength === 32 ? bytes : null;
    } catch { return null; }
  }
  private async key() {
    const bytes = this.keyBytes();
    if (!bytes) throw new AgentWebSettingsError(503, "搜索凭据加密密钥未正确配置");
    return crypto.subtle.importKey("raw", bytes.buffer as ArrayBuffer, "AES-GCM", false, ["encrypt", "decrypt"]);
  }
  private async encrypt(value: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode("agent-web:tavily:v1") },
      await this.key(),
      new TextEncoder().encode(value),
    );
    return `v1.${encode(iv)}.${encode(new Uint8Array(encrypted))}`;
  }
  private async decrypt(value: string): Promise<string> {
    try {
      const [version, iv, ciphertext, extra] = value.split(".");
      if (version !== "v1" || !iv || !ciphertext || extra) throw new Error("invalid");
      const plaintext = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: decode(iv).buffer as ArrayBuffer, additionalData: new TextEncoder().encode("agent-web:tavily:v1") },
        await this.key(),
        decode(ciphertext).buffer as ArrayBuffer,
      );
      return new TextDecoder().decode(plaintext);
    } catch {
      throw new AgentWebSettingsError(503, "搜索凭据无法读取，请重新保存 API Key");
    }
  }
}
