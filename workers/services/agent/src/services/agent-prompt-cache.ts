import type { AgentInputMessage } from "./agent-context-engine.js";
import type { AgentModelEndpoint } from "../interfaces/agent-model-gateway.js";

/** Only the main assembler marks these boundaries. Never parse delimiters from user text.
 * Project before budgeting so the extra message is counted and provider fallbacks start clean. */
export function projectPrompt(endpoint: AgentModelEndpoint, original: AgentInputMessage[]) {
  const first = original[0];
  const base = first?.cacheBase;
  if (!base || first.role !== "system" || !first.content.startsWith(base) || endpoint.context?.cacheLayout === false) return original;
  const dynamic = first.content.slice(base.length);
  if (!dynamic) return original;
  if (endpoint.apiStyle === "RESPONSES") {
    // Leave other compatible gateways on their original top-level instructions contract.
    if (!/^gpt-6\.3-astra(?:-|$)/i.test(endpoint.model) && endpoint.context?.cacheLayout !== true) return original;
    return [{ ...first, content: dynamic }, { role: "developer", content: base }, ...original.slice(1)];
  }
  const boundary = original.findIndex(message => message.turnBoundary);
  if (boundary < 1) return original;
  return [{ ...first, content: base }, ...original.slice(1, boundary),
    { role: "system", content: dynamic }, ...original.slice(boundary)];
}

export function cacheMetrics(inputTokens: number, cached: number | undefined) {
  const valid = cached !== undefined && Number.isSafeInteger(cached) && cached >= 0 && cached <= inputTokens;
  return {
    status: cached === undefined ? "unreported" : !valid ? "invalid" : cached > 0 ? "hit" : "miss",
    inputTokens, cachedTokens: valid ? cached : null,
    hitRatio: valid && inputTokens > 0 ? cached / inputTokens : null,
  };
}

/** Per-execution diagnostics only. No content or fingerprints leave the execution.
 * This compares wire items, not tokens, and never authorizes reuse or changes billing. */
export class PromptTrace {
  private previous?: { model: string; provider: number; style: string; tools: number;
    instructions: number; items: number[] };

  compare(endpoint: AgentModelEndpoint, payload: {
    messages?: unknown[]; input?: unknown[]; tools?: unknown[]; instructions?: string;
  }) {
    const before = this.previous;
    const current = { model: endpoint.model, provider: endpoint.providerId, style: endpoint.apiStyle,
      tools: fingerprint(payload.tools ?? []), instructions: fingerprint(payload.instructions ?? ""),
      items: (payload.messages ?? payload.input ?? []).map(fingerprint) };
    this.previous = current;
    if (!before) return { comparison: "first" };
    let sameItems = 0;
    while (sameItems < before.items.length && before.items[sameItems] === current.items[sameItems]) sameItems++;
    return { comparison: "previous", previousItems: before.items.length, sameItems,
      routeChanged: before.model !== current.model || before.provider !== current.provider || before.style !== current.style,
      toolsChanged: before.tools !== current.tools, instructionsChanged: before.instructions !== current.instructions };
  }
}

// Non-cryptographic by design: only used to compare consecutive local projections.
function fingerprint(value: unknown): number {
  const text = JSON.stringify(value);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return hash >>> 0;
}

/** Only a classified schema rejection can trigger the role-layout fallback. Never log provider bodies. */
export async function rejectsPromptLayout(response: Response): Promise<boolean> {
  if (![400, 422].includes(response.status) || !response.body) return false;
  const reader = response.body.getReader();
  try {
    const { value } = await reader.read();
    const reason = new TextDecoder().decode(value?.subarray(0, 4096));
    return /\bdeveloper\b|\bsystem (?:message|role)|\b(?:messages|input)\W*\d+\W+role\b|\bunsupported (?:message )?role\b/i.test(reason);
  } finally {
    void reader.cancel().catch(() => console.warn("agent.model.rejection-stream-cancel-failed"));
  }
}
