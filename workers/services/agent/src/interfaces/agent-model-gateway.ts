export interface AgentModelContext {
  window: number;
  output: number;
  semantic: boolean;
  /** false: legacy layout; true: also enable developer input on compatible Responses endpoints. */
  cacheLayout?: boolean;
  /** Force legacy text observations for incompatible gateways, or opt in to typed replay. */
  nativeToolHistory?: boolean;
  promptCacheKey?: boolean;
}

export interface AgentModelEndpoint {
  reasoningEfforts?: import("@dinqor/worker-runtime/reasoning").Effort[];
  context?: AgentModelContext;
  providerId: number;
  baseUrl: string;
  apiKey: string;
  model: string;
  apiStyle: "RESPONSES" | "CHAT_COMPLETIONS";
}

export interface AgentAvailableModel {
  supportsUltra?: boolean;
  reasoningEfforts?: import("@dinqor/worker-runtime/reasoning").Effort[];
  model: string;
  label: string;
  isDefault: boolean;
}

export interface AgentModelGatewayResult {
  managed: boolean;
  endpoints: AgentModelEndpoint[];
  availableModels?: AgentAvailableModel[];
  defaultModel?: string | null;
}

export interface AgentModelGateway {
  candidates(requestedModel?: string | null): Promise<AgentModelGatewayResult>;
}

export interface AgentModelEnvironment {
  CORE_SERVICE_URL?: string;
  CORE_SERVICE_TOKEN?: string;
  CORE_SERVICE?: { fetch(request: Request): Promise<Response> };
  AGENT_MODEL_BASE_URL?: string;
  AGENT_MODEL_API_KEY?: string;
  AGENT_MODEL_NAME?: string;
  AGENT_MODEL_CONTEXT?: string;
  AGENT_MODEL_API_STYLE?: string;
}
