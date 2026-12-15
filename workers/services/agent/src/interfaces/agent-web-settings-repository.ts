export interface AgentWebSettingsRecord {
  enabled: boolean;
  encryptedApiKey: string | null;
  switchThresholdPercent?: number;
  updatedAt: string;
}

export interface AgentWebSearchKeyRecord {
  id: string;
  name: string;
  encryptedApiKey: string;
  enabled: boolean;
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

/** Agent owns the platform search configuration and its encrypted multi-key pool. */
export interface AgentWebSettingsRepository {
  find(): Promise<AgentWebSettingsRecord | null>;
  save(input: {
    enabled: boolean;
    encryptedApiKey: string | null;
    switchThresholdPercent?: number;
    updatedBy: number;
  }): Promise<void>;
  listKeys?(): Promise<AgentWebSearchKeyRecord[]>;
  findKeyById?(id: string): Promise<AgentWebSearchKeyRecord | null>;
  upsertKey?(input: {
    id: string;
    name: string;
    encryptedApiKey: string;
    enabled: boolean;
    sortOrder: number;
    updatedBy: number;
  }): Promise<void>;
  deleteKey?(id: string): Promise<boolean>;
  updateKeyUsageSnapshot?(input: {
    id: string;
    cachedUsed: number | null;
    cachedLimit: number | null;
    cachedPlan: string | null;
    usageCheckedAt: string;
  }): Promise<void>;
  updateKeyConsoleSession?(input: {
    id: string;
    encryptedConsoleSession: string | null;
    consoleAccountEmail: string | null;
    consoleLastReset: string | null;
    updatedBy: number;
  }): Promise<void>;
  recordKeyCallOutcome?(input: {
    id: string;
    succeeded: boolean;
    now: string;
    errorSummary?: string | null;
  }): Promise<void>;
}
