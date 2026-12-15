import type { D1Binding } from "@dinqor/worker-runtime";
import type {
  AgentPluginConnectionInput,
  AgentPluginConnectionRecord,
  AgentPluginConnectionRepository,
  AgentPluginOAuthStateInput,
  AgentPluginOAuthStateRecord,
} from "../interfaces/agent-plugin-connection-repository.js";

const COLUMNS = `
  id, user_id AS userId, plugin_key AS pluginKey, provider, external_account AS externalAccount,
  granted_scopes AS grantedScopes, access_token_encrypted AS accessTokenEncrypted,
  refresh_token_encrypted AS refreshTokenEncrypted, access_token_expires_at AS accessTokenExpiresAt,
  status, created_at AS createdAt, updated_at AS updatedAt`;

/** Owner-scoped D1 storage for encrypted third-party tokens and one-time OAuth states. */
export class D1AgentPluginConnectionMapper implements AgentPluginConnectionRepository {
  constructor(private readonly db: D1Binding) {}

  async list(userId: number): Promise<AgentPluginConnectionRecord[]> {
    const rows = await this.db.prepare(`
      SELECT ${COLUMNS} FROM agent_plugin_connection WHERE user_id = ? ORDER BY plugin_key ASC
    `).bind(userId).all<AgentPluginConnectionRecord>();
    return rows.results;
  }

  find(userId: number, pluginKey: string): Promise<AgentPluginConnectionRecord | null> {
    return this.db.prepare(`
      SELECT ${COLUMNS} FROM agent_plugin_connection WHERE user_id = ? AND plugin_key = ?
    `).bind(userId, pluginKey).first<AgentPluginConnectionRecord>();
  }

  upsert(userId: number, pluginKey: string, input: AgentPluginConnectionInput): Promise<AgentPluginConnectionRecord | null> {
    // Re-authorizing replaces the tokens and resets status; the first connection time is preserved.
    return this.db.prepare(`
      INSERT INTO agent_plugin_connection (
        user_id, plugin_key, provider, external_account, granted_scopes,
        access_token_encrypted, refresh_token_encrypted, access_token_expires_at, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'CONNECTED')
      ON CONFLICT (user_id, plugin_key) DO UPDATE SET
        provider = excluded.provider,
        external_account = excluded.external_account,
        granted_scopes = excluded.granted_scopes,
        access_token_encrypted = excluded.access_token_encrypted,
        -- Providers only return a refresh token on consent; keep the old one if this grant has none.
        refresh_token_encrypted = COALESCE(excluded.refresh_token_encrypted, agent_plugin_connection.refresh_token_encrypted),
        access_token_expires_at = excluded.access_token_expires_at,
        status = 'CONNECTED',
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      RETURNING ${COLUMNS}
    `).bind(
      userId, pluginKey, input.provider, input.externalAccount, input.grantedScopes,
      input.accessTokenEncrypted, input.refreshTokenEncrypted, input.accessTokenExpiresAt,
    ).first<AgentPluginConnectionRecord>();
  }

  async updateTokens(userId: number, pluginKey: string, values: {
    accessTokenEncrypted: string;
    refreshTokenEncrypted?: string | null;
    accessTokenExpiresAt: string | null;
  }): Promise<boolean> {
    const result = await this.db.prepare(`
      UPDATE agent_plugin_connection SET
        access_token_encrypted = ?,
        refresh_token_encrypted = COALESCE(?, refresh_token_encrypted),
        access_token_expires_at = ?,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE user_id = ? AND plugin_key = ? AND status = 'CONNECTED'
    `).bind(values.accessTokenEncrypted, values.refreshTokenEncrypted ?? null, values.accessTokenExpiresAt, userId, pluginKey).run();
    return (result.meta?.changes ?? 0) > 0;
  }

  async markRevoked(userId: number, pluginKey: string): Promise<boolean> {
    const result = await this.db.prepare(`
      UPDATE agent_plugin_connection SET status = 'REVOKED', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE user_id = ? AND plugin_key = ?
    `).bind(userId, pluginKey).run();
    return (result.meta?.changes ?? 0) > 0;
  }

  async delete(userId: number, pluginKey: string): Promise<boolean> {
    const result = await this.db.prepare(
      "DELETE FROM agent_plugin_connection WHERE user_id = ? AND plugin_key = ?",
    ).bind(userId, pluginKey).run();
    return (result.meta?.changes ?? 0) > 0;
  }

  async insertState(input: AgentPluginOAuthStateInput): Promise<void> {
    await this.db.prepare(`
      INSERT INTO agent_plugin_oauth_state (state_hash, user_id, plugin_key, capabilities_json, code_verifier_encrypted, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).bind(input.stateHash, input.userId, input.pluginKey, input.capabilitiesJson, input.codeVerifierEncrypted, input.expiresAt).run();
  }

  consumeState(stateHash: string, nowIso: string): Promise<AgentPluginOAuthStateRecord | null> {
    // A single conditional UPDATE makes the state one-time even under concurrent callbacks.
    return this.db.prepare(`
      UPDATE agent_plugin_oauth_state SET used = 1
      WHERE state_hash = ? AND used = 0 AND expires_at > ?
      RETURNING user_id AS userId, plugin_key AS pluginKey, capabilities_json AS capabilitiesJson,
        code_verifier_encrypted AS codeVerifierEncrypted
    `).bind(stateHash, nowIso).first<AgentPluginOAuthStateRecord>();
  }

  async deleteExpiredStates(nowIso: string): Promise<void> {
    await this.db.prepare("DELETE FROM agent_plugin_oauth_state WHERE expires_at <= ? OR used = 1").bind(nowIso).run();
  }
}
