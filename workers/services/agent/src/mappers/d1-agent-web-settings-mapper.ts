import type { D1Binding } from "@dinqor/worker-runtime";
import type {
  AgentWebSearchKeyRecord,
  AgentWebSettingsRecord,
  AgentWebSettingsRepository,
} from "../interfaces/agent-web-settings-repository.js";

interface RawKeyRow {
  id: string;
  name: string;
  encryptedApiKey: string;
  enabled: number;
  sortOrder: number;
  cachedUsed: number | null;
  cachedLimit: number | null;
  cachedPlan: string | null;
  usageCheckedAt: string | null;
  encryptedConsoleSession?: string | null;
  consoleAccountEmail?: string | null;
  consoleLastReset?: string | null;
  lastUsedAt: string | null;
  lastError: string | null;
  updatedBy: number;
  createdAt: string;
  updatedAt: string;
}

function mapKeyRow(row: RawKeyRow): AgentWebSearchKeyRecord {
  return {
    ...row,
    enabled: row.enabled === 1,
    sortOrder: Number(row.sortOrder ?? 0),
    cachedUsed: typeof row.cachedUsed === "number" ? row.cachedUsed : null,
    cachedLimit: typeof row.cachedLimit === "number" ? row.cachedLimit : null,
    cachedPlan: row.cachedPlan ?? null,
    usageCheckedAt: row.usageCheckedAt ?? null,
    encryptedConsoleSession: row.encryptedConsoleSession ?? null,
    consoleAccountEmail: row.consoleAccountEmail ?? null,
    consoleLastReset: row.consoleLastReset ?? null,
    lastUsedAt: row.lastUsedAt ?? null,
    lastError: row.lastError ?? null,
    updatedBy: Number(row.updatedBy ?? 0),
  };
}

const SELECT_KEY_SQL_WITH_CONSOLE = `SELECT
  id,
  name,
  encrypted_api_key AS encryptedApiKey,
  enabled,
  sort_order AS sortOrder,
  cached_used AS cachedUsed,
  cached_limit AS cachedLimit,
  cached_plan AS cachedPlan,
  usage_checked_at AS usageCheckedAt,
  encrypted_console_session AS encryptedConsoleSession,
  console_account_email AS consoleAccountEmail,
  console_last_reset AS consoleLastReset,
  last_used_at AS lastUsedAt,
  last_error AS lastError,
  updated_by AS updatedBy,
  created_at AS createdAt,
  updated_at AS updatedAt
FROM agent_web_search_keys`;

const SELECT_KEY_SQL = `SELECT
  id,
  name,
  encrypted_api_key AS encryptedApiKey,
  enabled,
  sort_order AS sortOrder,
  cached_used AS cachedUsed,
  cached_limit AS cachedLimit,
  cached_plan AS cachedPlan,
  usage_checked_at AS usageCheckedAt,
  last_used_at AS lastUsedAt,
  last_error AS lastError,
  updated_by AS updatedBy,
  created_at AS createdAt,
  updated_at AS updatedAt
FROM agent_web_search_keys`;

/** Persists platform search settings and multi-key pool in Agent D1 without exposing plaintext credentials. */
export class D1AgentWebSettingsMapper implements AgentWebSettingsRepository {
  constructor(private readonly db: D1Binding) {}

  async find(): Promise<AgentWebSettingsRecord | null> {
    try {
      const row = await this.db.prepare(
        `SELECT enabled, encrypted_api_key AS encryptedApiKey,
                switch_threshold_percent AS switchThresholdPercent, updated_at AS updatedAt
           FROM agent_web_settings WHERE id = 1`,
      ).first<{ enabled: number; encryptedApiKey: string | null; switchThresholdPercent: number; updatedAt: string }>();
      return row ? {
        enabled: row.enabled === 1,
        encryptedApiKey: row.encryptedApiKey,
        switchThresholdPercent: Number(row.switchThresholdPercent ?? 90),
        updatedAt: row.updatedAt,
      } : null;
    } catch {
      const legacy = await this.db.prepare(
        `SELECT enabled, encrypted_api_key AS encryptedApiKey, updated_at AS updatedAt
           FROM agent_web_settings WHERE id = 1`,
      ).first<{ enabled: number; encryptedApiKey: string | null; updatedAt: string }>();
      return legacy ? { ...legacy, enabled: legacy.enabled === 1, switchThresholdPercent: 90 } : null;
    }
  }

  async save(input: {
    enabled: boolean;
    encryptedApiKey: string | null;
    switchThresholdPercent?: number;
    updatedBy: number;
  }): Promise<void> {
    const threshold = input.switchThresholdPercent ?? 90;
    try {
      await this.db.prepare(
        `INSERT INTO agent_web_settings (id, enabled, encrypted_api_key, switch_threshold_percent, updated_by)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           enabled = excluded.enabled,
           encrypted_api_key = excluded.encrypted_api_key,
           switch_threshold_percent = excluded.switch_threshold_percent,
           updated_by = excluded.updated_by,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      ).bind(input.enabled ? 1 : 0, input.encryptedApiKey, threshold, input.updatedBy).run();
    } catch {
      await this.db.prepare(
        `INSERT INTO agent_web_settings (id, enabled, encrypted_api_key, updated_by)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           enabled = excluded.enabled,
           encrypted_api_key = excluded.encrypted_api_key,
           updated_by = excluded.updated_by,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      ).bind(input.enabled ? 1 : 0, input.encryptedApiKey, input.updatedBy).run();
    }
  }

  async listKeys(): Promise<AgentWebSearchKeyRecord[]> {
    try {
      const rows = await this.db.prepare(
        `${SELECT_KEY_SQL_WITH_CONSOLE} ORDER BY sort_order ASC, created_at ASC, id ASC`,
      ).all<RawKeyRow>();
      return (rows.results ?? []).map(mapKeyRow);
    } catch {
      try {
        const rows = await this.db.prepare(
          `${SELECT_KEY_SQL} ORDER BY sort_order ASC, created_at ASC, id ASC`,
        ).all<RawKeyRow>();
        return (rows.results ?? []).map(mapKeyRow);
      } catch {
        return [];
      }
    }
  }

  async findKeyById(id: string): Promise<AgentWebSearchKeyRecord | null> {
    try {
      const row = await this.db.prepare(`${SELECT_KEY_SQL_WITH_CONSOLE} WHERE id = ?`).bind(id).first<RawKeyRow>();
      return row ? mapKeyRow(row) : null;
    } catch {
      try {
        const row = await this.db.prepare(`${SELECT_KEY_SQL} WHERE id = ?`).bind(id).first<RawKeyRow>();
        return row ? mapKeyRow(row) : null;
      } catch {
        return null;
      }
    }
  }

  async upsertKey(input: {
    id: string;
    name: string;
    encryptedApiKey: string;
    enabled: boolean;
    sortOrder: number;
    updatedBy: number;
  }): Promise<void> {
    await this.db.prepare(
      `INSERT INTO agent_web_search_keys (id, name, encrypted_api_key, enabled, sort_order, updated_by)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         encrypted_api_key = excluded.encrypted_api_key,
         enabled = excluded.enabled,
         sort_order = excluded.sort_order,
         last_error = CASE WHEN excluded.encrypted_api_key <> agent_web_search_keys.encrypted_api_key THEN NULL ELSE agent_web_search_keys.last_error END,
         cached_used = CASE WHEN excluded.encrypted_api_key <> agent_web_search_keys.encrypted_api_key THEN NULL ELSE agent_web_search_keys.cached_used END,
         cached_limit = CASE WHEN excluded.encrypted_api_key <> agent_web_search_keys.encrypted_api_key THEN NULL ELSE agent_web_search_keys.cached_limit END,
         cached_plan = CASE WHEN excluded.encrypted_api_key <> agent_web_search_keys.encrypted_api_key THEN NULL ELSE agent_web_search_keys.cached_plan END,
         usage_checked_at = CASE WHEN excluded.encrypted_api_key <> agent_web_search_keys.encrypted_api_key THEN NULL ELSE agent_web_search_keys.usage_checked_at END,
         updated_by = excluded.updated_by,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    ).bind(
      input.id,
      input.name,
      input.encryptedApiKey,
      input.enabled ? 1 : 0,
      input.sortOrder,
      input.updatedBy,
    ).run();
  }

  async deleteKey(id: string): Promise<boolean> {
    const res = await this.db.prepare(`DELETE FROM agent_web_search_keys WHERE id = ?`).bind(id).run();
    return Number(res.meta?.changes ?? 0) > 0;
  }

  async updateKeyUsageSnapshot(input: {
    id: string;
    cachedUsed: number | null;
    cachedLimit: number | null;
    cachedPlan: string | null;
    usageCheckedAt: string;
  }): Promise<void> {
    try {
      await this.db.prepare(
        `UPDATE agent_web_search_keys
            SET cached_used = ?, cached_limit = ?, cached_plan = ?, usage_checked_at = ?
          WHERE id = ?`,
      ).bind(input.cachedUsed, input.cachedLimit, input.cachedPlan, input.usageCheckedAt, input.id).run();
    } catch {
      // Non-blocking telemetry snapshot.
    }
  }

  async updateKeyConsoleSession(input: {
    id: string;
    encryptedConsoleSession: string | null;
    consoleAccountEmail: string | null;
    consoleLastReset: string | null;
    updatedBy: number;
  }): Promise<void> {
    await this.db.prepare(
      `UPDATE agent_web_search_keys
          SET encrypted_console_session = ?,
              console_account_email = ?,
              console_last_reset = ?,
              updated_by = ?,
              updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = ?`,
    ).bind(
      input.encryptedConsoleSession,
      input.consoleAccountEmail,
      input.consoleLastReset,
      input.updatedBy,
      input.id,
    ).run();
  }

  async recordKeyCallOutcome(input: {
    id: string;
    succeeded: boolean;
    now: string;
    errorSummary?: string | null;
  }): Promise<void> {
    try {
      if (input.succeeded) {
        await this.db.prepare(
          `UPDATE agent_web_search_keys
              SET last_used_at = ?,
                  last_error = NULL,
                  cached_used = CASE WHEN cached_used IS NOT NULL THEN cached_used + 1 ELSE NULL END
            WHERE id = ?`,
        ).bind(input.now, input.id).run();
      } else {
        await this.db.prepare(
          `UPDATE agent_web_search_keys
              SET last_error = ?
            WHERE id = ?`,
        ).bind((input.errorSummary ?? "调用失败").slice(0, 200), input.id).run();
      }
    } catch {
      // Non-blocking call outcome recording.
    }
  }
}
