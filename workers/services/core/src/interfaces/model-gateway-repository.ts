export interface AgentModelConfig {
  enabled: number;
  primaryProviderId: number | null;
  primaryModel: string | null;
  primaryApiStyle: string | null;
  fallbackProviderId: number | null;
  fallbackModel: string | null;
  fallbackApiStyle: string | null;
  selectableModelsJson?: string | null;
}

export interface ModelProviderConfig {
  id: number;
  baseUrl: string;
  encryptedApiKey: string;
}

export interface ModelGatewayRepository {
  findAgentConfig(): Promise<AgentModelConfig | null>;
  findFeatureConfig(featureKey: string): Promise<AgentModelConfig | null>;
  findEnabledProvider(id: number): Promise<ModelProviderConfig | null>;
}

export interface AgentModelEndpoint {
  reasoningEfforts?: import("@dinqor/worker-runtime/reasoning").Effort[];
  providerId: number;
  baseUrl: string;
  apiKey: string;
  model: string;
  apiStyle: string;
}

export interface AgentAvailableModel {
  reasoningEfforts?: import("@dinqor/worker-runtime/reasoning").Effort[];
  model: string;
  label: string;
  isDefault: boolean;
}

export interface AgentModelGatewaySnapshot {
  managed: boolean;
  candidates: AgentModelEndpoint[];
  availableModels?: AgentAvailableModel[];
  defaultModel?: string | null;
}
