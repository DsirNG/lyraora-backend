import type { AgentPluginProvider } from "./agent-plugin-connection-repository.js";

export interface AgentOAuthTokenSet {
  accessToken: string;
  refreshToken: string | null;
  /** Seconds until the access token expires; null when the provider token does not expire. */
  expiresInSeconds: number | null;
  /** Scopes the provider actually granted, space separated. */
  scope: string;
}

/** Typed provider failure; `invalidGrant` means the stored credential is no longer usable. */
export class AgentOAuthProviderError extends Error {
  constructor(readonly code: "exchange_failed" | "identity_failed" | "invalid_grant" | "unavailable", message: string) {
    super(message);
  }
}

/** Port to a third-party OAuth provider; keeps vendor payloads out of the plugin services. */
export interface AgentPluginOAuthProviderPort {
  configured(provider: AgentPluginProvider): boolean;
  authorizationUrl(provider: AgentPluginProvider, input: {
    redirectUri: string;
    state: string;
    codeChallenge: string;
    scopes: readonly string[];
  }): string;
  exchangeCode(provider: AgentPluginProvider, input: {
    code: string;
    redirectUri: string;
    codeVerifier: string;
  }): Promise<AgentOAuthTokenSet>;
  refresh(provider: AgentPluginProvider, refreshToken: string): Promise<AgentOAuthTokenSet>;
  /** Returns a display name for the connected account (GitHub login or Google email). */
  fetchAccount(provider: AgentPluginProvider, accessToken: string): Promise<string>;
  /** Best-effort revocation at the provider; failures must not block local disconnect. */
  revoke(provider: AgentPluginProvider, token: string): Promise<void>;
}
