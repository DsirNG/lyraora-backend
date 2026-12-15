import type { D1Binding } from "@dinqor/worker-runtime";
import type {
  AgentPluginInstallRecord,
  AgentPluginInstallStatus,
  AgentPluginRepository,
} from "../interfaces/agent-plugin-repository.js";

const COLUMNS = `
  id, user_id AS userId, plugin_key AS pluginKey, status,
  capabilities_json AS capabilitiesJson, created_at AS createdAt, updated_at AS updatedAt`;

/** Stores one owner-scoped install row per user and plugin in the Agent D1 database. */
export class D1AgentPluginMapper implements AgentPluginRepository {
  constructor(private readonly db: D1Binding) {}

  async list(userId: number): Promise<AgentPluginInstallRecord[]> {
    const rows = await this.db.prepare(`
      SELECT ${COLUMNS} FROM agent_plugin_install
      WHERE user_id = ?
      ORDER BY plugin_key ASC
    `).bind(userId).all<AgentPluginInstallRecord>();
    return rows.results;
  }

  upsert(
    userId: number,
    pluginKey: string,
    status: AgentPluginInstallStatus,
    capabilitiesJson: string,
  ): Promise<AgentPluginInstallRecord | null> {
    // One atomic statement keeps concurrent installs from racing on the (user, plugin) key;
    // created_at is preserved on conflict so the first install time stays meaningful.
    return this.db.prepare(`
      INSERT INTO agent_plugin_install (user_id, plugin_key, status, capabilities_json)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (user_id, plugin_key) DO UPDATE SET
        status = excluded.status,
        capabilities_json = excluded.capabilities_json,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      RETURNING ${COLUMNS}
    `).bind(userId, pluginKey, status, capabilitiesJson).first<AgentPluginInstallRecord>();
  }
}
