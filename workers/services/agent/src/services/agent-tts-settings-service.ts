import { maskSecret } from "@dinqor/worker-runtime";
import {
  AGENT_TTS_DEFAULT_REGION,
  AGENT_TTS_REGIONS,
  AGENT_TTS_VOICES,
  type AgentTtsEnvironment,
  type AgentTtsRegion,
  type AgentTtsVoice,
} from "../interfaces/agent-tts.js";
import type { AgentTtsSettingsRepository } from "../interfaces/agent-tts-settings-repository.js";
import { parseAgentTtsConfig, type AgentTtsConfig } from "./agent-tts-service.js";

export interface AgentTtsSettingsEnvironment extends AgentTtsEnvironment {
  AGENT_WEB_CREDENTIAL_ENCRYPTION_KEY?: string;
  AGENT_MCP_CREDENTIAL_ENCRYPTION_KEY?: string;
}

export class AgentTtsSettingsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface AgentTtsRuntime {
  config: AgentTtsConfig;
  /** Decrypted Azure key for the provider adapter; never leaves the service layer. */
  azureKey?: string;
  azureRegion: AgentTtsRegion;
}

const MAX_MONTHLY_BUDGET = 10_000_000;
const MAX_DAILY_CAP = 1_000_000;
const MAX_OWNER_IDS = 20;
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const decode = (text: string) => Uint8Array.from(atob(text), char => char.charCodeAt(0));

function intInRange(value: unknown, min: number, max: number, message: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new AgentTtsSettingsError(400, message);
  }
  return value;
}

function parseOwnerUserIds(value: unknown): number[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_OWNER_IDS
    || value.some(id => !Number.isSafeInteger(id) || (id as number) <= 0)) {
    throw new AgentTtsSettingsError(400, "站长用户 ID 需为正整数列表");
  }
  return [...new Set(value as number[])];
}

/**
 * Admin-managed voice-reply settings, mirroring the web-search settings:
 * the Azure Speech key is write-only (AES-GCM encrypted in D1, only a
 * masked hint is ever returned) and admin values win over AZURE_* env
 * vars, which remain the fallback until the first admin save.
 */
export class AgentTtsSettingsService {
  constructor(
    private readonly repository: AgentTtsSettingsRepository,
    private readonly env: AgentTtsSettingsEnvironment,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private envRegion(): AgentTtsRegion {
    const raw = this.env.AZURE_SPEECH_REGION?.trim().toLowerCase() ?? "";
    return (AGENT_TTS_REGIONS as readonly string[]).includes(raw)
      ? (raw as AgentTtsRegion)
      : AGENT_TTS_DEFAULT_REGION;
  }

  private async storedKeyHint(encrypted: string | null): Promise<string | null> {
    if (!encrypted) return null;
    try {
      return maskSecret(await this.decrypt(encrypted));
    } catch {
      return null;
    }
  }

  async view() {
    const row = await this.repository.find().catch(() => null);
    const envConfig = parseAgentTtsConfig(this.env);
    const now = this.now();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
    const monthUsedChars = await this.repository.monthAzureUsage(monthStart, monthEnd).catch(() => null);

    if (row) {
      return {
        provider: "azure",
        enabled: row.enabled,
        apiKeyConfigured: Boolean(row.encryptedApiKey),
        apiKeyHint: await this.storedKeyHint(row.encryptedApiKey),
        region: row.region,
        regions: AGENT_TTS_REGIONS,
        defaultVoice: row.defaultVoice,
        voices: AGENT_TTS_VOICES,
        monthlyCharBudget: row.monthlyCharBudget,
        ownerReserveChars: row.ownerReserveChars,
        userDailyCharCap: row.userDailyCharCap,
        ownerUserIds: row.ownerUserIds,
        monthUsedChars,
        encryptionReady: Boolean(this.keyBytes()),
        source: "admin" as const,
        updatedAt: row.updatedAt,
      };
    }
    const envKey = this.env.AZURE_SPEECH_KEY?.trim() || null;
    return {
      provider: "azure",
      enabled: envConfig.enabled,
      apiKeyConfigured: Boolean(envKey),
      apiKeyHint: maskSecret(envKey),
      region: this.envRegion(),
      regions: AGENT_TTS_REGIONS,
      defaultVoice: envConfig.defaultVoice,
      voices: AGENT_TTS_VOICES,
      monthlyCharBudget: envConfig.monthlyCharBudget,
      ownerReserveChars: envConfig.ownerReserveChars,
      userDailyCharCap: envConfig.userDailyCharCap,
      ownerUserIds: [...envConfig.ownerUserIds],
      monthUsedChars,
      encryptionReady: Boolean(this.keyBytes()),
      source: envKey || envConfig.enabled ? ("environment" as const) : ("unconfigured" as const),
      updatedAt: null,
    };
  }

  async save(value: unknown, adminId: number) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new AgentTtsSettingsError(400, "语音配置格式不正确");
    }
    const input = value as Record<string, unknown>;
    const allowed = [
      "enabled", "apiKey", "clearApiKey", "region", "defaultVoice",
      "monthlyCharBudget", "ownerReserveChars", "userDailyCharCap", "ownerUserIds",
    ];
    if (typeof input.enabled !== "boolean"
      || Object.keys(input).some(key => !allowed.includes(key))
      || (input.apiKey !== undefined && typeof input.apiKey !== "string")
      || (input.clearApiKey !== undefined && typeof input.clearApiKey !== "boolean")) {
      throw new AgentTtsSettingsError(400, "语音配置参数不合法");
    }
    if (typeof input.region !== "string"
      || !(AGENT_TTS_REGIONS as readonly string[]).includes(input.region)) {
      throw new AgentTtsSettingsError(400, "Azure 区域不支持");
    }
    if (typeof input.defaultVoice !== "string"
      || !(AGENT_TTS_VOICES as readonly string[]).includes(input.defaultVoice)) {
      throw new AgentTtsSettingsError(400, "不支持的语音音色");
    }
    const monthlyCharBudget = intInRange(input.monthlyCharBudget, 0, MAX_MONTHLY_BUDGET, "月度字符预算不合法");
    const ownerReserveChars = intInRange(input.ownerReserveChars, 0, MAX_MONTHLY_BUDGET, "站长预留字符数不合法");
    if (ownerReserveChars > monthlyCharBudget) {
      throw new AgentTtsSettingsError(400, "站长预留字符数不能超过月度预算");
    }
    const userDailyCharCap = intInRange(input.userDailyCharCap, 0, MAX_DAILY_CAP, "每日字符上限不合法");
    const ownerUserIds = parseOwnerUserIds(input.ownerUserIds);

    const key = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (key && (key.length > 1000 || /\s|[\u0000-\u001f\u007f]/.test(key))) {
      throw new AgentTtsSettingsError(400, "API Key 格式不正确");
    }
    if (key && input.clearApiKey) {
      throw new AgentTtsSettingsError(400, "不能同时更新和清除 API Key");
    }

    const row = await this.repository.find().catch(() => null);
    let encryptedApiKey = row?.encryptedApiKey ?? null;
    if (input.clearApiKey) {
      encryptedApiKey = null;
    } else if (key) {
      encryptedApiKey = await this.encrypt(key);
    } else if (!row && this.env.AZURE_SPEECH_KEY?.trim()) {
      // First admin save adopts the env key into encrypted storage, like web search.
      encryptedApiKey = await this.encrypt(this.env.AZURE_SPEECH_KEY.trim());
    }
    const edgeConfigured = Boolean(this.env.EDGE_TTS_SERVICE_URL?.trim() && this.env.EDGE_TTS_SERVICE_TOKEN?.trim());
    if (input.enabled && !encryptedApiKey && !edgeConfigured) {
      throw new AgentTtsSettingsError(400, "启用语音回复前请先添加 Azure Speech 密钥");
    }

    await this.repository.save({
      enabled: input.enabled,
      encryptedApiKey,
      region: input.region as AgentTtsRegion,
      defaultVoice: input.defaultVoice as AgentTtsVoice,
      monthlyCharBudget,
      ownerReserveChars,
      userDailyCharCap,
      ownerUserIds,
      updatedBy: adminId,
    });
    return this.view();
  }

  /**
   * Effective runtime for synthesis. An admin row wins outright (including
   * a cleared key or disabled switch); env vars only apply before the
   * first admin save. A key that cannot be decrypted degrades to
   * Edge/browser fallback instead of failing the request.
   */
  async runtime(): Promise<AgentTtsRuntime> {
    const row = await this.repository.find().catch(() => null);
    if (!row) {
      return {
        config: parseAgentTtsConfig(this.env),
        azureKey: this.env.AZURE_SPEECH_KEY?.trim() || undefined,
        azureRegion: this.envRegion(),
      };
    }
    let azureKey: string | undefined;
    if (row.encryptedApiKey) {
      try {
        azureKey = await this.decrypt(row.encryptedApiKey);
      } catch {
        console.warn("agent.tts.settings_key_unreadable");
      }
    }
    return {
      config: {
        enabled: row.enabled,
        defaultVoice: row.defaultVoice,
        monthlyCharBudget: row.monthlyCharBudget,
        ownerReserveChars: Math.min(row.ownerReserveChars, row.monthlyCharBudget),
        ownerUserIds: new Set(row.ownerUserIds),
        userDailyCharCap: row.userDailyCharCap,
      },
      azureKey,
      azureRegion: row.region,
    };
  }

  private keyBytes(): Uint8Array | null {
    try {
      const bytes = decode(this.env.AGENT_WEB_CREDENTIAL_ENCRYPTION_KEY ?? this.env.AGENT_MCP_CREDENTIAL_ENCRYPTION_KEY ?? "");
      return bytes.byteLength === 32 ? bytes : null;
    } catch { return null; }
  }
  private async key() {
    const bytes = this.keyBytes();
    if (!bytes) throw new AgentTtsSettingsError(503, "语音凭据加密密钥未正确配置");
    return crypto.subtle.importKey("raw", bytes.buffer as ArrayBuffer, "AES-GCM", false, ["encrypt", "decrypt"]);
  }
  private async encrypt(value: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: new TextEncoder().encode("agent-tts:azure:v1") },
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
        { name: "AES-GCM", iv: decode(iv).buffer as ArrayBuffer, additionalData: new TextEncoder().encode("agent-tts:azure:v1") },
        await this.key(),
        decode(ciphertext).buffer as ArrayBuffer,
      );
      return new TextDecoder().decode(plaintext);
    } catch {
      throw new AgentTtsSettingsError(503, "语音凭据无法读取，请重新保存 API Key");
    }
  }
}
