/**
 * Ports and shared types for agent conversation voice replies (TTS).
 *
 * The service layer depends only on these contracts; Azure Speech and the
 * optional self-hosted Edge-TTS service are adapters in the mapper layer.
 * Browser speechSynthesis remains the final fallback in the frontend, so
 * every failure here is allowed to surface as a plain error response.
 */

export const AGENT_TTS_VOICES = [
  "zh-CN-XiaoxiaoNeural",
  "zh-CN-XiaoyiNeural",
  "zh-CN-YunxiNeural",
  "zh-CN-YunyangNeural",
  "en-US-AriaNeural",
  "en-US-GuyNeural",
] as const;

export type AgentTtsVoice = (typeof AGENT_TTS_VOICES)[number];

export const AGENT_TTS_DEFAULT_VOICE: AgentTtsVoice = "zh-CN-XiaoxiaoNeural";

/** Azure Speech regions offered in the admin console; eastasia is the default. */
export const AGENT_TTS_REGIONS = [
  "eastasia",
  "southeastasia",
  "japaneast",
  "koreacentral",
  "australiaeast",
  "centralindia",
  "westeurope",
  "northeurope",
  "uksouth",
  "eastus",
  "eastus2",
  "westus2",
  "centralus",
  "brazilsouth",
] as const;

export type AgentTtsRegion = (typeof AGENT_TTS_REGIONS)[number];

export const AGENT_TTS_DEFAULT_REGION: AgentTtsRegion = "eastasia";

export type AgentTtsProviderName = "azure" | "edge";

export interface AgentTtsSynthesisInput {
  /** Cleaned, length-capped text that is safe to speak. */
  text: string;
  voice: AgentTtsVoice;
  /** Speaking-rate adjustment in percent, -50..+100. */
  ratePercent: number;
  signal?: AbortSignal;
}

export interface AgentTtsSynthesisResult {
  audio: ArrayBuffer;
  provider: AgentTtsProviderName;
  /** Characters charged against the provider quota for this synthesis. */
  chars: number;
  voice: AgentTtsVoice;
}

/** One speech provider (Azure Speech, self-hosted Edge-TTS, ...). */
export interface AgentTtsProviderPort {
  readonly name: AgentTtsProviderName;
  synthesize(input: AgentTtsSynthesisInput): Promise<ArrayBuffer>;
}

export type AgentTtsProviderErrorKind = "quota" | "auth" | "invalid" | "unavailable";

/**
 * Normalized provider failure. Vendor response bodies and credentials must
 * never be copied into this error; `kind` is all the service layer needs to
 * decide whether to try the next provider.
 */
export class AgentTtsProviderError extends Error {
  constructor(
    readonly provider: AgentTtsProviderName,
    readonly kind: AgentTtsProviderErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "AgentTtsProviderError";
  }
}

export type AgentTtsUsageStatus = "reserved" | "success" | "failed";

export interface AgentTtsAzureReservation {
  userId: number;
  voice: AgentTtsVoice;
  chars: number;
  /** UTC calendar-month window [monthStart, monthEnd) as ISO strings. */
  monthStart: string;
  monthEnd: string;
  /** Monthly Azure budget this caller may draw from (owner reserve applied). */
  allowedMonthlyChars: number;
  /** UTC day window [dayStart, dayEnd) as ISO strings. */
  dayStart: string;
  dayEnd: string;
  /** Per-user daily Azure cap, or null when the caller is exempt (owner). */
  dailyCharCap: number | null;
  nowIso: string;
}

export interface AgentTtsUsageRecord {
  userId: number;
  provider: AgentTtsProviderName;
  voice: AgentTtsVoice;
  chars: number;
  status: AgentTtsUsageStatus;
  nowIso: string;
}

/**
 * Usage ledger port. Azure reservations are conditional inserts so two
 * concurrent requests cannot both spend the same remaining budget; only
 * `reserved` and `success` Azure rows count toward the budget, so a failed
 * provider call releases its reservation when marked `failed`.
 */
export interface AgentTtsQuotaRepositoryPort {
  /** Returns the ledger row id, or null when quota policy blocks the call. */
  reserveAzure(reservation: AgentTtsAzureReservation): Promise<number | null>;
  recordUsage(record: AgentTtsUsageRecord): Promise<number>;
  markUsage(id: number, status: Exclude<AgentTtsUsageStatus, "reserved">): Promise<void>;
}

/** Runtime configuration for the TTS feature; secrets stay out of source. */
export interface AgentTtsEnvironment {
  AZURE_SPEECH_KEY?: string;
  AZURE_SPEECH_REGION?: string;
  AZURE_TTS_ENABLED?: string;
  AZURE_TTS_MONTHLY_CHAR_BUDGET?: string;
  AZURE_TTS_OWNER_RESERVE_CHARS?: string;
  AZURE_TTS_OWNER_USER_IDS?: string;
  AZURE_TTS_USER_DAILY_CHAR_CAP?: string;
  AZURE_TTS_DEFAULT_VOICE?: string;
  EDGE_TTS_SERVICE_URL?: string;
  EDGE_TTS_SERVICE_TOKEN?: string;
}
