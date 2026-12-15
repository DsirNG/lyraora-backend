import type {
  AgentPluginConnectionRecord,
  AgentPluginConnectionRepository,
  AgentPluginProvider,
} from "../interfaces/agent-plugin-connection-repository.js";
import { AgentOAuthProviderError, type AgentPluginOAuthProviderPort } from "../interfaces/agent-plugin-oauth-provider.js";
import type { AgentPluginRepository } from "../interfaces/agent-plugin-repository.js";
import { findAgentPlugin, type AgentPluginDefinition } from "./agent-plugin-catalog.js";
import type { AgentPluginCredentialCipher } from "./agent-plugin-credential-cipher.js";

const STATE_TTL_MS = 10 * 60 * 1000;
const REFRESH_SKEW_MS = 60 * 1000;

/** Scopes that a broader granted scope already includes (GitHub returns the broadest grant). */
const IMPLIED_SCOPES: Record<string, readonly string[]> = {
  user: ["read:user", "user:email", "user:follow"],
  repo: ["public_repo"],
};
/** Identity scopes Google adds on its own; they never count towards a plugin's capability scopes. */
const IDENTITY_SCOPES = new Set(["openid", "email", "profile"]);

export type AgentPluginOAuthFailure = "not_configured" | "access_denied" | "state_invalid" | "exchange_failed" | "identity_failed" | "unknown";

export interface AgentPluginOAuthCallbackResult {
  pluginKey: string | null;
  ok: boolean;
  reason?: AgentPluginOAuthFailure;
}

export interface AgentPluginOAuthConfig {
  /** Public origin of this API as registered with the provider, e.g. https://api.example.com. */
  publicApiBase: string | null;
  /** Origin of the SPA the browser is sent back to after the provider flow. */
  frontendUrl: string | null;
}

/** Raised when a tool needs a plugin connection that is missing, revoked or temporarily unreachable. */
export class AgentPluginConnectionError extends Error {
  constructor(readonly code: "PLUGIN_NOT_CONNECTED" | "PLUGIN_PROVIDER_UNAVAILABLE", message: string, readonly retryable = false) {
    super(message);
  }
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Whether `granted` (space separated) satisfies every needed scope, honouring broader implied scopes. */
export function satisfiesScopes(granted: string, needed: readonly string[]): boolean {
  const have = new Set(granted.split(/\s+/).filter(Boolean));
  for (const scope of [...have]) for (const implied of IMPLIED_SCOPES[scope] ?? []) have.add(implied);
  return needed.every((scope) => IDENTITY_SCOPES.has(scope) || have.has(scope));
}

/** The provider we can actually run OAuth against; catalog entries for future providers yield null. */
function connectableProvider(plugin: AgentPluginDefinition): AgentPluginProvider | null {
  return plugin.provider === "github" || plugin.provider === "google" || plugin.provider === "notion" ? plugin.provider : null;
}

/** Union of OAuth scopes required by the given capabilities of a plugin. */
export function requiredScopes(plugin: AgentPluginDefinition, capabilityKeys: readonly string[]): string[] {
  const scopes = new Set<string>();
  for (const capability of plugin.capabilities) {
    if (capabilityKeys.includes(capability.key)) for (const scope of capability.scopes ?? []) scopes.add(scope);
  }
  return [...scopes];
}

/**
 * Owns third-party OAuth connections for plugins: authorization start, the browser callback,
 * token storage and refresh, and disconnect. Tokens are encrypted at rest and never leave this service.
 */
export class AgentPluginOAuthService {
  constructor(
    private readonly connections: AgentPluginConnectionRepository,
    private readonly installs: AgentPluginRepository,
    private readonly providers: AgentPluginOAuthProviderPort,
    private readonly cipher: AgentPluginCredentialCipher,
    private readonly config: AgentPluginOAuthConfig,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** True when this server can actually run the OAuth flow for the plugin's provider. */
  isConfigured(plugin: AgentPluginDefinition): boolean {
    const provider = connectableProvider(plugin);
    return provider !== null
      && this.providers.configured(provider)
      && this.cipher.configured
      && Boolean(this.config.publicApiBase)
      && Boolean(this.config.frontendUrl);
  }

  listConnections(userId: number): Promise<AgentPluginConnectionRecord[]> {
    return this.connections.list(userId);
  }

  findConnection(userId: number, pluginKey: string): Promise<AgentPluginConnectionRecord | null> {
    return this.connections.find(userId, pluginKey);
  }

  /** Creates a one-time state and returns the provider authorization URL for the user to open. */
  async begin(userId: number, plugin: AgentPluginDefinition, capabilities: readonly string[]): Promise<string> {
    const provider = connectableProvider(plugin);
    if (!provider || !this.isConfigured(plugin)) throw new Error("Plugin OAuth is not configured");
    const state = base64Url(crypto.getRandomValues(new Uint8Array(32)));
    const verifier = base64Url(crypto.getRandomValues(new Uint8Array(48)));
    const challenge = base64Url(await sha256(verifier));
    const nowIso = this.now().toISOString();
    await this.connections.deleteExpiredStates(nowIso);
    await this.connections.insertState({
      stateHash: toHex(await sha256(state)),
      userId,
      pluginKey: plugin.key,
      capabilitiesJson: JSON.stringify(capabilities),
      codeVerifierEncrypted: await this.cipher.encrypt(verifier),
      expiresAt: new Date(this.now().getTime() + STATE_TTL_MS).toISOString(),
    });
    return this.providers.authorizationUrl(provider, {
      redirectUri: this.redirectUri(provider),
      state,
      codeChallenge: challenge,
      scopes: requiredScopes(plugin, capabilities),
    });
  }

  /**
   * Completes an authorization for the CALLING user. The state must have been issued to that same user:
   * this is what stops a login-CSRF where an attacker lures a victim into finishing the attacker's flow.
   * Never throws: every failure maps to a stable reason code.
   */
  async complete(userId: number, params: { code: string | null; state: string | null; error: string | null }): Promise<AgentPluginOAuthCallbackResult> {
    if (!params.state) return { pluginKey: null, ok: false, reason: "state_invalid" };
    let pluginKey: string | null = null;
    try {
      const stored = await this.connections.consumeState(toHex(await sha256(params.state)), this.now().toISOString());
      if (!stored || stored.userId !== userId) return { pluginKey: null, ok: false, reason: "state_invalid" };
      pluginKey = stored.pluginKey;
      const plugin = findAgentPlugin(stored.pluginKey);
      const provider = plugin ? connectableProvider(plugin) : null;
      if (!plugin || !provider || !this.isConfigured(plugin)) return { pluginKey, ok: false, reason: "not_configured" };
      if (params.error || !params.code) return { pluginKey, ok: false, reason: "access_denied" };

      const capabilities = parseStringArray(stored.capabilitiesJson);
      const needed = requiredScopes(plugin, capabilities);
      const verifier = await this.cipher.decrypt(stored.codeVerifierEncrypted);
      const tokens = await this.providers.exchangeCode(provider, {
        code: params.code, redirectUri: this.redirectUri(provider), codeVerifier: verifier,
      });
      // Google lets users untick individual scopes on the consent screen; refuse a partial grant.
      if (!satisfiesScopes(tokens.scope, needed)) {
        await this.providers.revoke(provider, tokens.accessToken);
        return { pluginKey, ok: false, reason: "access_denied" };
      }
      let account: string;
      try {
        account = await this.providers.fetchAccount(provider, tokens.accessToken);
      } catch (error) {
        await this.providers.revoke(provider, tokens.accessToken);
        return { pluginKey, ok: false, reason: error instanceof AgentOAuthProviderError ? "identity_failed" : "unknown" };
      }
      const expiresAt = tokens.expiresInSeconds === null ? null
        : new Date(this.now().getTime() + tokens.expiresInSeconds * 1000).toISOString();
      const saved = await this.connections.upsert(stored.userId, plugin.key, {
        provider,
        externalAccount: account,
        grantedScopes: tokens.scope,
        accessTokenEncrypted: await this.cipher.encrypt(tokens.accessToken),
        refreshTokenEncrypted: tokens.refreshToken ? await this.cipher.encrypt(tokens.refreshToken) : null,
        accessTokenExpiresAt: expiresAt,
      });
      if (!saved) return { pluginKey, ok: false, reason: "unknown" };
      const install = await this.installs.upsert(stored.userId, plugin.key, "INSTALLED", JSON.stringify(capabilities));
      if (!install) return { pluginKey, ok: false, reason: "unknown" };
      return { pluginKey, ok: true };
    } catch (error) {
      const reason: AgentPluginOAuthFailure = error instanceof AgentOAuthProviderError
        ? (error.code === "exchange_failed" ? "exchange_failed" : error.code === "identity_failed" ? "identity_failed" : "unknown")
        : "unknown";
      console.error("Plugin OAuth completion failed", reason);
      return { pluginKey, ok: false, reason };
    }
  }

  /** Returns a usable access token, refreshing it first when it is about to expire. */
  async accessToken(userId: number, pluginKey: string): Promise<string> {
    const connection = await this.connections.find(userId, pluginKey);
    if (!connection || connection.status !== "CONNECTED") {
      throw new AgentPluginConnectionError("PLUGIN_NOT_CONNECTED", "插件尚未连接账号或授权已失效，请在插件页重新连接");
    }
    const expiresAt = connection.accessTokenExpiresAt ? Date.parse(connection.accessTokenExpiresAt) : null;
    if (expiresAt === null || expiresAt - this.now().getTime() > REFRESH_SKEW_MS) {
      return this.decryptAccess(connection);
    }
    if (!connection.refreshTokenEncrypted) {
      await this.connections.markRevoked(userId, pluginKey);
      throw new AgentPluginConnectionError("PLUGIN_NOT_CONNECTED", "插件授权已过期，请在插件页重新连接");
    }
    try {
      const refreshed = await this.providers.refresh(connection.provider, await this.cipher.decrypt(connection.refreshTokenEncrypted));
      const nextExpiry = refreshed.expiresInSeconds === null ? null
        : new Date(this.now().getTime() + refreshed.expiresInSeconds * 1000).toISOString();
      await this.connections.updateTokens(userId, pluginKey, {
        accessTokenEncrypted: await this.cipher.encrypt(refreshed.accessToken),
        // Some providers (Notion) rotate the refresh token; others do not return one at all.
        refreshTokenEncrypted: refreshed.refreshToken ? await this.cipher.encrypt(refreshed.refreshToken) : connection.refreshTokenEncrypted,
        accessTokenExpiresAt: nextExpiry,
      });
      return refreshed.accessToken;
    } catch (error) {
      if (error instanceof AgentOAuthProviderError && error.code === "invalid_grant") {
        await this.connections.markRevoked(userId, pluginKey);
        throw new AgentPluginConnectionError("PLUGIN_NOT_CONNECTED", "插件授权已被撤销，请在插件页重新连接");
      }
      throw new AgentPluginConnectionError("PLUGIN_PROVIDER_UNAVAILABLE", "插件服务商暂时不可用，请稍后重试", true);
    }
  }

  /** Revokes at the provider (best effort) and removes the stored tokens. */
  async disconnect(userId: number, pluginKey: string): Promise<void> {
    const connection = await this.connections.find(userId, pluginKey);
    if (!connection) return;
    try {
      await this.providers.revoke(connection.provider, await this.cipher.decrypt(connection.accessTokenEncrypted));
    } catch {
      // Undecryptable or unreachable: still delete locally so the user can start over.
    }
    await this.connections.delete(userId, pluginKey);
  }

  /**
   * Builds the fixed-origin SPA URL the provider callback forwards the browser to. The SPA then calls
   * `complete` with the user's own token. The target origin is configuration, never caller-controlled.
   */
  callbackRedirect(provider: AgentPluginProvider, params: { code: string | null; state: string | null; error: string | null }): string | null {
    if (!this.config.frontendUrl) return null;
    const target = new URL("/app", this.config.frontendUrl);
    target.searchParams.set("view", "plugins");
    target.searchParams.set("oauth", "callback");
    target.searchParams.set("provider", provider);
    if (params.state) target.searchParams.set("state", params.state);
    if (params.code) target.searchParams.set("code", params.code);
    if (params.error) target.searchParams.set("error", params.error);
    return target.toString();
  }

  /**
   * Notion's connection settings only accept the redirect URI registered there, so it keeps its own
   * path; GitHub and Google use the shared `/api/auth/<provider>/callback` convention.
   */
  private redirectUri(provider: AgentPluginProvider): string {
    const base = (this.config.publicApiBase ?? "").replace(/\/+$/, "");
    return provider === "notion"
      ? `${base}/api/oauth/notion/callback`
      : `${base}/api/auth/${provider}/callback`;
  }

  private decryptAccess(connection: AgentPluginConnectionRecord): Promise<string> {
    return this.cipher.decrypt(connection.accessTokenEncrypted).catch(() => {
      throw new AgentPluginConnectionError("PLUGIN_NOT_CONNECTED", "无法读取插件凭据，请在插件页重新连接");
    });
  }
}

function parseStringArray(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}
