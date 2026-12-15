/** Provider-independent public-web evidence; snippets are not fetched page bodies. */
export interface AgentWebSource {
  sourceId: string;
  title: string;
  url: string;
  snippet: string;
  publishedAt: string | null;
  retrievedAt: string;
  content?: string;
  truncated?: boolean;
}

export interface AgentWebSearchInput {
  query: string;
  limit: number;
  timeRange?: "day" | "week" | "month" | "year";
  domains?: string[];
}

export interface AgentWebProviderSource {
  title?: string;
  url: string;
  snippet?: string;
  publishedAt?: string;
  content?: string;
}

export interface AgentWebProviderUsage {
  currentPlan: string | null;
  planUsage: number | null;
  planLimit: number | null;
  keyUsage: number | null;
  keyLimit: number | null;
  searchUsage: number | null;
  extractUsage: number | null;
  paygoUsage?: number | null;
  paygoLimit?: number | null;
  crawlUsage?: number | null;
  mapUsage?: number | null;
  researchUsage?: number | null;
}

export type AgentWebUsageErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "SESSION_EXPIRED"
  | "RATE_LIMITED"
  | "TIMEOUT"
  | "INVALID_RESPONSE"
  | "UPSTREAM_ERROR";

export interface AgentWebUsageFetchResult {
  ok: boolean;
  usage: AgentWebProviderUsage | null;
  statusCode?: number;
  errorCode?: AgentWebUsageErrorCode;
  errorMessage?: string;
}

export interface AgentWebConsoleAccount {
  email: string | null;
  name: string | null;
  currentPlan: string | null;
  usage: number | null;
  limit: number | null;
  addonLimit: number | null;
  paygoUsage: number | null;
  paygoLimit: number | null;
  lastReset: string | null;
  resetCycle: string | null;
}

export interface AgentWebConsoleAccountFetchResult {
  ok: boolean;
  account: AgentWebConsoleAccount | null;
  statusCode?: number;
  errorCode?: AgentWebUsageErrorCode;
  errorMessage?: string;
}

/** Remote search/extraction adapter. The Worker never fetches model-supplied URLs. */
export interface AgentWebResearchPort {
  images?(input: AgentWebSearchInput, signal: AbortSignal): Promise<{ url: string; description?: string; sourceUrl?: string }[]>;
  search(input: AgentWebSearchInput, signal: AbortSignal): Promise<AgentWebProviderSource[]>;
  read(url: string, signal: AbortSignal): Promise<AgentWebProviderSource>;
  usage?(signal: AbortSignal): Promise<AgentWebProviderUsage | null>;
  fetchUsage?(signal: AbortSignal): Promise<AgentWebUsageFetchResult>;
  fetchConsoleAccount?(appSession: string, signal: AbortSignal): Promise<AgentWebConsoleAccountFetchResult>;
}

export interface AgentWebResearchEnvironment {
  AGENT_WEB_SEARCH_ENABLED?: string;
  TAVILY_API_KEY?: string;
}

export class AgentWebResearchError extends Error {
  constructor(readonly code: string, message: string, readonly retryable = false) {
    super(message);
    this.name = "AgentWebResearchError";
  }
}
