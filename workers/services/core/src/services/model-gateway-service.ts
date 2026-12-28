import { modelEfforts } from "@dinqor/worker-runtime/reasoning";
import type { D1Binding } from "@dinqor/worker-runtime";
import { decryptSecret } from "./secret-service.js";
import { D1ModelGatewayMapper } from "../mappers/d1-model-gateway-mapper.js";
import type { SelectableChatModelConfig } from "../interfaces/feature-model-config-repository.js";
import type {
  AgentAvailableModel,
  AgentModelEndpoint,
  AgentModelGatewaySnapshot,
} from "../interfaces/model-gateway-repository.js";

export interface ModelGatewayEnvironment {
  DB: D1Binding;
  ADMIN_MODEL_GATEWAY_ENABLED?: string;
  MODEL_PROVIDER_ENCRYPTION_KEY?: string;
}

function parseSelectableModels(raw?: string | null): SelectableChatModelConfig[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SelectableChatModelConfig =>
        Boolean(item)
        && typeof item === "object"
        && typeof (item as Record<string, unknown>).model === "string"
        && Number.isSafeInteger(Number((item as Record<string, unknown>).primaryProviderId)),
    );
  } catch {
    return [];
  }
}

async function resolveEndpointSlots(
  mapper: D1ModelGatewayMapper,
  encryptionKey: string | undefined,
  slots: Array<{ id: number | null | undefined; model: string | null | undefined; apiStyle: string | null | undefined }>,
): Promise<AgentModelEndpoint[]> {
  const candidates: AgentModelEndpoint[] = [];
  for (const slot of slots) {
    if (!slot.id || !slot.model?.trim()) continue;
    const provider = await mapper.findEnabledProvider(slot.id);
    if (!provider || !provider.baseUrl || !provider.encryptedApiKey) continue;
    let providerUrl: URL;
    try {
      providerUrl = new URL(provider.baseUrl);
    } catch {
      continue;
    }
    if (providerUrl.protocol !== "https:" && providerUrl.hostname !== "127.0.0.1"
      && providerUrl.hostname !== "localhost") continue;
    const apiKey = await decryptSecret(provider.encryptedApiKey, encryptionKey);
    if (!apiKey) continue;
    candidates.push({
      providerId: provider.id,
      baseUrl: provider.baseUrl.replace(/\/+$/, ""),
      apiKey,
      model: slot.model.trim(),
      apiStyle: slot.apiStyle?.trim() || "RESPONSES",
    });
  }
  return candidates;
}

export async function resolveAgentModelGateway(
  env: ModelGatewayEnvironment,
  requestedModel?: string | null,
): Promise<AgentModelGatewaySnapshot> {
  if (env.ADMIN_MODEL_GATEWAY_ENABLED !== "true") return { managed: false, candidates: [] };
  const mapper = new D1ModelGatewayMapper(env.DB);
  const config = await mapper.findFeatureConfig("agent");
  if (!config || config.enabled !== 1) return { managed: true, candidates: [], availableModels: [], defaultModel: null };

  const selectable = parseSelectableModels(config.selectableModelsJson);
  if (selectable.length > 0) {
    const validEntries: Array<{ entry: SelectableChatModelConfig; candidates: AgentModelEndpoint[] }> = [];
    for (const entry of selectable) {
      const endpoints = await resolveEndpointSlots(mapper, env.MODEL_PROVIDER_ENCRYPTION_KEY, [
        { id: entry.primaryProviderId, model: entry.model, apiStyle: entry.primaryApiStyle },
        { id: entry.fallbackProviderId, model: entry.model, apiStyle: entry.fallbackApiStyle },
      ]);
      for (const endpoint of endpoints) {
        endpoint.reasoningEfforts = modelEfforts(endpoint.model, endpoint.apiStyle, entry.reasoningEfforts);
      }
      if (endpoints.length > 0) validEntries.push({ entry, candidates: endpoints });
    }
    if (validEntries.length > 0) {
      const defaultIdx = Math.max(0, validEntries.findIndex(({ entry }) => entry.isDefault));
      const availableModels: AgentAvailableModel[] = validEntries.map(({ entry, candidates }, index) => ({
        reasoningEfforts: candidates[0]!.reasoningEfforts,
        model: entry.model.trim(),
        label: entry.label?.trim() || entry.model.trim(),
        isDefault: index === defaultIdx,
      }));
      const defaultModel = availableModels[defaultIdx]?.model ?? null;
      const requested = requestedModel?.trim().toLowerCase() || "";
      const chosen = requested
        ? (validEntries.find(({ entry }) => entry.model.trim().toLowerCase() === requested) ?? validEntries[defaultIdx]!)
        : validEntries[defaultIdx]!;
      return { managed: true, candidates: chosen.candidates, availableModels, defaultModel };
    }
  }

  const candidates = await resolveEndpointSlots(mapper, env.MODEL_PROVIDER_ENCRYPTION_KEY, [
    { id: config.primaryProviderId, model: config.primaryModel, apiStyle: config.primaryApiStyle },
    { id: config.fallbackProviderId, model: config.fallbackModel, apiStyle: config.fallbackApiStyle },
  ]);
  const primaryName = candidates[0]?.model ?? config.primaryModel?.trim() ?? null;
  return {
    managed: true,
    candidates,
    availableModels: primaryName ? [{ model: primaryName, label: primaryName, isDefault: true,
      reasoningEfforts: modelEfforts(primaryName, candidates[0]?.apiStyle ?? "RESPONSES") }] : [],
    defaultModel: primaryName,
  };
}

export async function resolveFeatureModelGateway(
  env: ModelGatewayEnvironment,
  featureKey: string,
): Promise<AgentModelGatewaySnapshot> {
  if (env.ADMIN_MODEL_GATEWAY_ENABLED !== "true") return { managed: false, candidates: [] };
  const mapper = new D1ModelGatewayMapper(env.DB);
  const config = await mapper.findFeatureConfig(featureKey);
  if (!config || config.enabled !== 1) return { managed: true, candidates: [] };

  const candidates = await resolveEndpointSlots(mapper, env.MODEL_PROVIDER_ENCRYPTION_KEY, [
    { id: config.primaryProviderId, model: config.primaryModel, apiStyle: config.primaryApiStyle },
    { id: config.fallbackProviderId, model: config.fallbackModel, apiStyle: config.fallbackApiStyle },
  ]);
  return { managed: true, candidates };
}

/**
 * Resolves model candidates for conversational image editing (`/images/edits`).
 *
 * When `blog_agent_image_edit` is explicitly enabled, only its own primary and fallback
 * slots are used so administrators can pair a chat-based still-image generator with a
 * dedicated `/images/edits` provider. When disabled, it falls back to `IMAGES_GENERATIONS`
 * candidates configured under `blog_agent_image` to keep single-slot deployments working.
 */
export async function resolveImageEditModelGateway(
  env: ModelGatewayEnvironment,
): Promise<AgentModelGatewaySnapshot> {
  if (env.ADMIN_MODEL_GATEWAY_ENABLED !== "true") return { managed: false, candidates: [] };
  const mapper = new D1ModelGatewayMapper(env.DB);
  const editConfig = await mapper.findFeatureConfig("blog_agent_image_edit");
  const sourceKey = editConfig && editConfig.enabled === 1 ? "blog_agent_image_edit" : "blog_agent_image";
  const snapshot = await resolveFeatureModelGateway(env, sourceKey);
  return {
    ...snapshot,
    candidates: snapshot.candidates.filter((item) => item.apiStyle === "IMAGES_GENERATIONS"),
  };
}
