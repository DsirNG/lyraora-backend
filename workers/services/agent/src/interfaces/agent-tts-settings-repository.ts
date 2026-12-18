import type { AgentTtsRegion, AgentTtsVoice } from "./agent-tts.js";

/** Admin-managed voice-reply settings; the Azure key only ever exists encrypted at rest. */
export interface AgentTtsSettingsRecord {
  enabled: boolean;
  encryptedApiKey: string | null;
  region: AgentTtsRegion;
  defaultVoice: AgentTtsVoice;
  monthlyCharBudget: number;
  ownerReserveChars: number;
  userDailyCharCap: number;
  ownerUserIds: number[];
  updatedAt: string;
}

export interface AgentTtsSettingsSaveInput {
  enabled: boolean;
  encryptedApiKey: string | null;
  region: AgentTtsRegion;
  defaultVoice: AgentTtsVoice;
  monthlyCharBudget: number;
  ownerReserveChars: number;
  userDailyCharCap: number;
  ownerUserIds: number[];
  updatedBy: number;
}

/** Agent owns the platform voice configuration, mirroring the web-search settings table. */
export interface AgentTtsSettingsRepository {
  find(): Promise<AgentTtsSettingsRecord | null>;
  save(input: AgentTtsSettingsSaveInput): Promise<void>;
  /** Azure characters charged in [monthStart, monthEnd); null when the ledger is unavailable. */
  monthAzureUsage(monthStart: string, monthEnd: string): Promise<number | null>;
}
