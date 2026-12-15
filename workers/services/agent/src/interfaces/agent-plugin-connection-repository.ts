export type AgentPluginProvider = "github" | "google" | "notion";
export type AgentPluginConnectionStatus = "CONNECTED" | "REVOKED";

export interface AgentPluginConnectionRecord {
  id: number;
  userId: number;
  pluginKey: string;
  provider: AgentPluginProvider;
  externalAccount: string | null;
  grantedScopes: string;
  accessTokenEncrypted: string;
  refreshTokenEncrypted: string | null;
  accessTokenExpiresAt: string | null;
  status: AgentPluginConnectionStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AgentPluginConnectionInput {
  provider: AgentPluginProvider;
  externalAccount: string | null;
  grantedScopes: string;
  accessTokenEncrypted: string;
  refreshTokenEncrypted: string | null;
  accessTokenExpiresAt: string | null;
}

export interface AgentPluginOAuthStateInput {
  stateHash: string;
  userId: number;
  pluginKey: string;
  capabilitiesJson: string;
  codeVerifierEncrypted: string;
  expiresAt: string;
}

export interface AgentPluginOAuthStateRecord {
  userId: number;
  pluginKey: string;
  capabilitiesJson: string;
  codeVerifierEncrypted: string;
}

/** Persistence port for third-party account connections and one-time OAuth states. */
export interface AgentPluginConnectionRepository {
  list(userId: number): Promise<AgentPluginConnectionRecord[]>;
  find(userId: number, pluginKey: string): Promise<AgentPluginConnectionRecord | null>;
  upsert(userId: number, pluginKey: string, input: AgentPluginConnectionInput): Promise<AgentPluginConnectionRecord | null>;
  updateTokens(userId: number, pluginKey: string, values: {
    accessTokenEncrypted: string;
    refreshTokenEncrypted?: string | null;
    accessTokenExpiresAt: string | null;
  }): Promise<boolean>;
  markRevoked(userId: number, pluginKey: string): Promise<boolean>;
  delete(userId: number, pluginKey: string): Promise<boolean>;
  insertState(input: AgentPluginOAuthStateInput): Promise<void>;
  /** Atomically marks a live state as used and returns it; null if unknown, expired or already used. */
  consumeState(stateHash: string, nowIso: string): Promise<AgentPluginOAuthStateRecord | null>;
  deleteExpiredStates(nowIso: string): Promise<void>;
}
