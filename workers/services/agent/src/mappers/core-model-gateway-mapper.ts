import { modelEfforts } from "@dinqor/worker-runtime/reasoning";
import type {
  AgentAvailableModel,
  AgentModelEndpoint,
  AgentModelEnvironment,
  AgentModelGateway,
  AgentModelGatewayResult,
} from "../interfaces/agent-model-gateway.js";

import { contextFor } from "../services/agent-context-engine.js";

interface GatewayResponse {
  managed?: unknown;
  candidates?: unknown;
  availableModels?: unknown;
  defaultModel?: unknown;
}

function isAvailableModel(value: unknown): value is AgentAvailableModel {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return typeof item.model === "string" && item.model.trim().length > 0
    && typeof item.label === "string"
    && typeof item.isDefault === "boolean";
}

function isEndpoint(value: unknown): value is AgentModelEndpoint {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (typeof item.providerId !== "number" || !Number.isSafeInteger(item.providerId)
    || typeof item.baseUrl !== "string" || typeof item.apiKey !== "string"
    || typeof item.model !== "string") return false;
  let url: URL;
  try {
    url = new URL(item.baseUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return false;
  return true;
}

export class CoreModelGatewayMapper implements AgentModelGateway {
  constructor(private readonly env: AgentModelEnvironment) {}

  // Scoped to the execution graph, never shared across users, workers or configuration epochs.
  private readonly cache = new Map<string, { until: number; value: Promise<AgentModelGatewayResult> }>();

  async candidates(requestedModel?: string | null): Promise<AgentModelGatewayResult> {
    const normalized = typeof requestedModel === "string" && requestedModel.trim()
      ? requestedModel.trim().slice(0, 100)
      : null;
    const key = normalized ? normalized.toLowerCase() : "__default__";
    const entry = this.cache.get(key);
    if (!entry || entry.until <= Date.now()) {
      if (this.cache.size >= 32) this.cache.clear();
      const value = this.loadCandidates(normalized);
      this.cache.set(key, { until: Date.now() + 30_000, value });
      value.catch(() => { if (this.cache.get(key)?.value === value) this.cache.delete(key); });
    }
    return structuredClone(await this.cache.get(key)!.value);
  }

  private async loadCandidates(requestedModel: string | null): Promise<AgentModelGatewayResult> {
    if (this.env.CORE_SERVICE_URL && this.env.CORE_SERVICE_TOKEN) {
      const url = new URL("/internal/agent/model-config", this.env.CORE_SERVICE_URL);
      if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
        throw new Error("模型服务配置暂不可用");
      }
      const request = new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-dinqor-service-token": this.env.CORE_SERVICE_TOKEN,
        },
        body: JSON.stringify(requestedModel ? { model: requestedModel } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(5_000),
      });
      const response = this.env.CORE_SERVICE
        ? await this.env.CORE_SERVICE.fetch(request)
        : await fetch(request);
      if (!response.ok) throw new Error("模型服务配置暂不可用");
      const value: unknown = await response.json();
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("模型服务配置暂不可用");
      }
      const result = value as GatewayResponse;
      if (typeof result.managed !== "boolean" || !Array.isArray(result.candidates)) {
        throw new Error("模型服务配置暂不可用");
      }
      const candidates = result.candidates.filter(isEndpoint).map((endpoint) => ({
        ...endpoint,
        reasoningEfforts: modelEfforts(endpoint.model, endpoint.apiStyle, endpoint.reasoningEfforts),
        context: contextFor(this.env.AGENT_MODEL_CONTEXT, endpoint.model),
        apiStyle: endpoint.apiStyle === "CHAT_COMPLETIONS" ? "CHAT_COMPLETIONS" as const : "RESPONSES" as const,
      }));
      const catalog: AgentAvailableModel[] = Array.isArray(result.availableModels)
        ? result.availableModels.filter(isAvailableModel)
        : (candidates[0]?.model ? [{ model: candidates[0].model, label: candidates[0].model, isDefault: true }] : []);
      const availableModels = catalog.map(({ model, label, isDefault, reasoningEfforts }) => ({
        model, label, isDefault,
        reasoningEfforts: modelEfforts(model, candidates.find(c => c.model === model)?.apiStyle ?? "RESPONSES", reasoningEfforts),
      }));
      const defaultModel = typeof result.defaultModel === "string" && result.defaultModel.trim()
        ? result.defaultModel.trim()
        : (availableModels.find((m) => m.isDefault)?.model ?? availableModels[0]?.model ?? null);
      if (result.managed) return { managed: true, endpoints: candidates, availableModels, defaultModel };
    }

    const baseUrl = this.env.AGENT_MODEL_BASE_URL?.trim().replace(/\/+$/, "");
    const apiKey = this.env.AGENT_MODEL_API_KEY?.trim();
    const model = this.env.AGENT_MODEL_NAME?.trim();
    if (!baseUrl || !apiKey || !model) return { managed: false, endpoints: [], availableModels: [], defaultModel: null };
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      return { managed: false, endpoints: [], availableModels: [], defaultModel: null };
    }
    if (parsed.protocol !== "https:" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      return { managed: false, endpoints: [], availableModels: [], defaultModel: null };
    }
    const apiStyle = this.env.AGENT_MODEL_API_STYLE?.trim().toUpperCase() === "CHAT_COMPLETIONS"
      ? "CHAT_COMPLETIONS" : "RESPONSES";
    const reasoningEfforts = modelEfforts(model, apiStyle);
    return {
      managed: false,
      endpoints: [{ providerId: 0, baseUrl, apiKey, model, apiStyle, reasoningEfforts, context: contextFor(this.env.AGENT_MODEL_CONTEXT, model) }],
      availableModels: [{ model, label: model, isDefault: true, reasoningEfforts }],
      defaultModel: model,
    };
  }
}
