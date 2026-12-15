import type { D1Binding } from "@dinqor/worker-runtime";
import type { AgentUserPreferencesRepository } from "../interfaces/agent-user-preferences-repository.js";

interface PreferenceRow {
  miniappChatEnabled: number;
}

/** Persists per-user mini-program chat preferences in Agent D1. */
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
}
