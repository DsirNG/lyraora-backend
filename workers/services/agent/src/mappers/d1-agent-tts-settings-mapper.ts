import type { D1Binding } from "@dinqor/worker-runtime";
import {
  AGENT_TTS_DEFAULT_REGION,
  AGENT_TTS_DEFAULT_VOICE,
  AGENT_TTS_REGIONS,
  AGENT_TTS_VOICES,
  type AgentTtsRegion,
  type AgentTtsVoice,
} from "../interfaces/agent-tts.js";
import type {
  AgentTtsSettingsRecord,
  AgentTtsSettingsRepository,
  AgentTtsSettingsSaveInput,
} from "../interfaces/agent-tts-settings-repository.js";

interface RawRow {
  enabled: number;
  encryptedApiKey: string | null;
  region: string;
  defaultVoice: string;
  monthlyCharBudget: number;
  ownerReserveChars: number;
  userDailyCharCap: number;
  ownerUserIds: string;
  updatedAt: string;
}

function parseOwnerIds(raw: string): number[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is number => Number.isSafeInteger(id) && (id as number) > 0);
  } catch {
    return [];
  }
}

/** Persists admin voice settings in Agent D1 without exposing the plaintext Azure key. */
export class D1AgentTtsSettingsMapper implements AgentTtsSettingsRepository {
  constructor(private readonly db: D1Binding) {}

  async find(): Promise<AgentTtsSettingsRecord | null> {
    const row = await this.db.prepare(
      `SELECT enabled, encrypted_api_key AS encryptedApiKey, region,
              default_voice AS defaultVoice, monthly_char_budget AS monthlyCharBudget,
              owner_reserve_chars AS ownerReserveChars, user_daily_char_cap AS userDailyCharCap,
              owner_user_ids AS ownerUserIds, updated_at AS updatedAt
         FROM agent_tts_settings WHERE id = 1`,
    ).first<RawRow>();
    if (!row) return null;
    return {
      enabled: row.enabled === 1,
      encryptedApiKey: row.encryptedApiKey,
      region: (AGENT_TTS_REGIONS as readonly string[]).includes(row.region)
        ? (row.region as AgentTtsRegion)
        : AGENT_TTS_DEFAULT_REGION,
      defaultVoice: (AGENT_TTS_VOICES as readonly string[]).includes(row.defaultVoice)
        ? (row.defaultVoice as AgentTtsVoice)
        : AGENT_TTS_DEFAULT_VOICE,
      monthlyCharBudget: Number(row.monthlyCharBudget ?? 450_000),
      ownerReserveChars: Number(row.ownerReserveChars ?? 150_000),
      userDailyCharCap: Number(row.userDailyCharCap ?? 20_000),
      ownerUserIds: parseOwnerIds(row.ownerUserIds ?? "[]"),
      updatedAt: row.updatedAt,
    };
  }

  async save(input: AgentTtsSettingsSaveInput): Promise<void> {
    await this.db.prepare(
      `INSERT INTO agent_tts_settings
         (id, enabled, encrypted_api_key, region, default_voice, monthly_char_budget,
          owner_reserve_chars, user_daily_char_cap, owner_user_ids, updated_by)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         enabled = excluded.enabled,
         encrypted_api_key = excluded.encrypted_api_key,
         region = excluded.region,
         default_voice = excluded.default_voice,
         monthly_char_budget = excluded.monthly_char_budget,
         owner_reserve_chars = excluded.owner_reserve_chars,
         user_daily_char_cap = excluded.user_daily_char_cap,
         owner_user_ids = excluded.owner_user_ids,
         updated_by = excluded.updated_by,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    ).bind(
      input.enabled ? 1 : 0,
      input.encryptedApiKey,
      input.region,
      input.defaultVoice,
      input.monthlyCharBudget,
      input.ownerReserveChars,
      input.userDailyCharCap,
      JSON.stringify(input.ownerUserIds),
      input.updatedBy,
    ).run();
  }

  async monthAzureUsage(monthStart: string, monthEnd: string): Promise<number | null> {
    try {
      const row = await this.db.prepare(
        `SELECT COALESCE(SUM(chars), 0) AS used FROM agent_tts_usage
          WHERE provider = 'azure' AND status IN ('reserved', 'success')
            AND created_at >= ? AND created_at < ?`,
      ).bind(monthStart, monthEnd).first<{ used: number }>();
      return Number(row?.used ?? 0);
    } catch {
      // Ledger migration not applied yet; the admin page just hides usage.
      return null;
    }
  }
}
