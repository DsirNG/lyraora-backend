import type { D1Binding } from "@dinqor/worker-runtime";
import type { AgentUserPreferencesRepository } from "../interfaces/agent-user-preferences-repository.js";
import { normalizeApprovalMode, type AgentApprovalMode } from "../services/agent-approval-policy.js";

interface PreferenceRow {
  miniappChatEnabled: number;
  approvalMode?: string;
}

/** Persists per-user Agent preferences (mini-program chat & tool approval mode) in Agent D1. */
export class D1AgentUserPreferencesMapper implements AgentUserPreferencesRepository {
  constructor(private readonly db: D1Binding) {}

  async isMiniappChatEnabled(userId: number): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT miniapp_chat_enabled AS miniappChatEnabled FROM agent_user_preferences WHERE user_id = ?")
      .bind(userId)
      .first<PreferenceRow>();
    return row?.miniappChatEnabled === 1;
  }

  async setMiniappChatEnabled(userId: number, enabled: boolean): Promise<boolean> {
    const flag = enabled ? 1 : 0;
    const now = new Date().toISOString();
    await this.db
      .prepare(`INSERT INTO agent_user_preferences (user_id, miniapp_chat_enabled, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          miniapp_chat_enabled = excluded.miniapp_chat_enabled,
          updated_at = excluded.updated_at`)
      .bind(userId, flag, now)
      .run();
    return enabled;
  }

  async getApprovalMode(userId: number): Promise<AgentApprovalMode> {
    try {
      const row = await this.db
        .prepare("SELECT approval_mode AS approvalMode FROM agent_user_preferences WHERE user_id = ?")
        .bind(userId)
        .first<PreferenceRow>();
      return normalizeApprovalMode(row?.approvalMode);
    } catch {
      return "ask";
    }
  }

  async setApprovalMode(userId: number, mode: AgentApprovalMode): Promise<AgentApprovalMode> {
    const normalized = normalizeApprovalMode(mode);
    const now = new Date().toISOString();
    await this.db
      .prepare(`INSERT INTO agent_user_preferences (user_id, miniapp_chat_enabled, approval_mode, updated_at)
        VALUES (?, 0, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          approval_mode = excluded.approval_mode,
          updated_at = excluded.updated_at`)
      .bind(userId, normalized, now)
      .run();
    return normalized;
  }
}
