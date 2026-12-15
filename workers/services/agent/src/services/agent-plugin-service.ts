import type { AgentPluginConnectionRecord } from "../interfaces/agent-plugin-connection-repository.js";
import type { AgentPluginInstallRecord, AgentPluginRepository } from "../interfaces/agent-plugin-repository.js";
import {
  AGENT_PLUGIN_CATALOG,
  findAgentPlugin,
  type AgentPluginAccess,
  type AgentPluginDefinition,
} from "./agent-plugin-catalog.js";
import {
  AgentPluginOAuthService,
  requiredScopes,
  satisfiesScopes,
  type AgentPluginOAuthCallbackResult,
} from "./agent-plugin-oauth-service.js";
import {
  buildToolPolicy,
  type AgentPluginPolicyPort,
  type AgentPluginToolPolicy,
} from "./agent-plugin-policy.js";

/** Typed failure carrying the HTTP status the controller should answer with. */
export class AgentPluginError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface AgentPluginView {
  key: string;
  category: AgentPluginDefinition["category"];
  kind: AgentPluginDefinition["kind"];
  status: AgentPluginDefinition["status"];
  version: string;
  provider: AgentPluginDefinition["provider"];
  capabilities: Array<{ key: string; access: AgentPluginAccess }>;
  installed: boolean;
  grantedCapabilities: string[];
  installedAt: string | null;
  /** Provider account (GitHub login / Google email) for connected OAuth plugins. */
  connectedAccount: string | null;
  /** Set only when the user must visit the provider to (re)authorize; nothing has been changed yet. */
  authorizationUrl?: string;
}

/**
 * Owns the plugin install lifecycle and the capability grants that gate Agent tools.
 * Grants are always validated against the server catalog and scoped to the calling user.
 * OAuth plugins are only installed once the provider flow has completed for that user.
 */
export class AgentPluginService implements AgentPluginPolicyPort {
  constructor(
    private readonly repository: AgentPluginRepository,
    private readonly oauth?: AgentPluginOAuthService,
  ) {}

  async list(userId: number): Promise<AgentPluginView[]> {
    const [records, connections] = await Promise.all([this.installRecords(userId), this.connectionRecords(userId)]);
    return AGENT_PLUGIN_CATALOG.map((plugin) => this.toView(plugin, records.get(plugin.key), connections.get(plugin.key)));
  }

  async install(userId: number, key: string, capabilities: readonly string[]): Promise<AgentPluginView> {
    return this.save(userId, this.requireInstallable(key), capabilities);
  }

  async updateCapabilities(userId: number, key: string, capabilities: readonly string[]): Promise<AgentPluginView> {
    return this.save(userId, this.requireInstallable(key), capabilities);
  }

  /** Keeps an UNINSTALLED row so a default-installed platform plugin is not silently re-enabled. */
  async uninstall(userId: number, key: string): Promise<void> {
    const plugin = this.requirePlugin(key);
    if (plugin.kind === "OAUTH") await this.oauth?.disconnect(userId, plugin.key);
    const saved = await this.repository.upsert(userId, plugin.key, "UNINSTALLED", "[]");
    if (!saved) throw new Error("Plugin uninstall failed");
  }

  /** Finishes a provider authorization for the calling user; see AgentPluginOAuthService.complete. */
  async completeOAuth(userId: number, params: { code: string | null; state: string | null; error: string | null }): Promise<AgentPluginOAuthCallbackResult> {
    if (!this.oauth) return { pluginKey: null, ok: false, reason: "not_configured" };
    return this.oauth.complete(userId, params);
  }

  /** Where the provider callback sends the browser: the SPA, which then completes the flow as the user. */
  callbackRedirect(provider: "github" | "google" | "notion", params: { code: string | null; state: string | null; error: string | null }): string | null {
    return this.oauth?.callbackRedirect(provider, params) ?? null;
  }

  async toolPolicy(userId: number): Promise<AgentPluginToolPolicy> {
    const [records, connections] = await Promise.all([this.installRecords(userId), this.connectionRecords(userId)]);
    const granted = new Map<string, ReadonlySet<string>>();
    for (const plugin of AGENT_PLUGIN_CATALOG) {
      granted.set(plugin.key, new Set(this.effectiveCapabilities(plugin, records.get(plugin.key), connections.get(plugin.key))));
    }
    return buildToolPolicy(granted);
  }

  private async save(userId: number, plugin: AgentPluginDefinition, requested: readonly string[]): Promise<AgentPluginView> {
    const capabilities = this.validateCapabilities(plugin, requested);
    if (plugin.kind === "OAUTH") return this.saveOAuth(userId, plugin, capabilities);
    const saved = await this.repository.upsert(userId, plugin.key, "INSTALLED", JSON.stringify(capabilities));
    if (!saved) throw new Error("Plugin install failed");
    return this.toView(plugin, saved, undefined);
  }

  private async saveOAuth(userId: number, plugin: AgentPluginDefinition, capabilities: string[]): Promise<AgentPluginView> {
    const oauth = this.oauth!;
    const connection = await oauth.findConnection(userId, plugin.key);
    const needed = requiredScopes(plugin, capabilities);
    if (connection?.status === "CONNECTED" && satisfiesScopes(connection.grantedScopes, needed)) {
      // The account already granted enough scopes: only the capability selection changes, no redirect.
      const saved = await this.repository.upsert(userId, plugin.key, "INSTALLED", JSON.stringify(capabilities));
      if (!saved) throw new Error("Plugin install failed");
      return this.toView(plugin, saved, connection);
    }
    const authorizationUrl = await oauth.begin(userId, plugin, capabilities);
    const records = await this.installRecords(userId);
    return { ...this.toView(plugin, records.get(plugin.key), connection ?? undefined), authorizationUrl };
  }

  private validateCapabilities(plugin: AgentPluginDefinition, requested: readonly string[]): string[] {
    const known = new Set(plugin.capabilities.map((capability) => capability.key));
    const unique = [...new Set(requested)];
    if (unique.length === 0) throw new AgentPluginError(400, "请至少授权一项能力");
    if (unique.some((capability) => !known.has(capability))) throw new AgentPluginError(400, "包含未知的插件能力");
    // Keep catalog order so stored grants are stable regardless of request order.
    return plugin.capabilities.map((capability) => capability.key).filter((capability) => unique.includes(capability));
  }

  private requirePlugin(key: string): AgentPluginDefinition {
    const plugin = findAgentPlugin(key);
    if (!plugin) throw new AgentPluginError(404, "插件不存在");
    return plugin;
  }

  private requireInstallable(key: string): AgentPluginDefinition {
    const plugin = this.requirePlugin(key);
    if (this.availability(plugin) !== "AVAILABLE") throw new AgentPluginError(409, "插件暂未开放安装");
    return plugin;
  }

  /** OAuth plugins are COMING_SOON until the server has working OAuth credentials for their provider. */
  private availability(plugin: AgentPluginDefinition): AgentPluginDefinition["status"] {
    if (plugin.status !== "AVAILABLE") return "COMING_SOON";
    if (plugin.kind === "OAUTH" && !(this.oauth?.isConfigured(plugin))) return "COMING_SOON";
    return "AVAILABLE";
  }

  private async installRecords(userId: number): Promise<Map<string, AgentPluginInstallRecord>> {
    return new Map((await this.repository.list(userId)).map((record) => [record.pluginKey, record]));
  }

  private async connectionRecords(userId: number): Promise<Map<string, AgentPluginConnectionRecord>> {
    if (!this.oauth) return new Map();
    return new Map((await this.oauth.listConnections(userId)).map((record) => [record.pluginKey, record]));
  }

  private effectiveCapabilities(
    plugin: AgentPluginDefinition,
    record: AgentPluginInstallRecord | undefined,
    connection: AgentPluginConnectionRecord | undefined,
  ): string[] {
    const all = plugin.capabilities.map((capability) => capability.key);
    // A third-party plugin only grants anything while its account connection is alive.
    if (plugin.kind === "OAUTH" && connection?.status !== "CONNECTED") return [];
    if (!record) return plugin.defaultInstalled ? all : [];
    if (record.status !== "INSTALLED") return [];
    try {
      const parsed: unknown = JSON.parse(record.capabilitiesJson);
      if (!Array.isArray(parsed)) return [];
      // Drop capabilities that were removed from the catalog since the grant was stored.
      return parsed.filter((item): item is string => typeof item === "string" && all.includes(item));
    } catch {
      return [];
    }
  }

  private toView(
    plugin: AgentPluginDefinition,
    record: AgentPluginInstallRecord | undefined,
    connection: AgentPluginConnectionRecord | undefined,
  ): AgentPluginView {
    const status = this.availability(plugin);
    const granted = this.effectiveCapabilities(plugin, record, connection);
    const installed = status === "AVAILABLE"
      && (plugin.kind === "OAUTH" ? granted.length > 0 : record ? record.status === "INSTALLED" : plugin.defaultInstalled);
    return {
      key: plugin.key,
      category: plugin.category,
      kind: plugin.kind,
      status,
      version: plugin.version,
      provider: plugin.provider,
      capabilities: plugin.capabilities.map(({ key, access }) => ({ key, access })),
      installed,
      grantedCapabilities: installed ? granted : [],
      installedAt: installed && record?.status === "INSTALLED" ? record.createdAt : null,
      connectedAccount: plugin.kind === "OAUTH" && connection?.status === "CONNECTED" ? connection.externalAccount : null,
    };
  }
}
