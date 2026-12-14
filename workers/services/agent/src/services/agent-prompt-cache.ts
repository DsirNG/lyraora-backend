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
  }
  const boundary = original.findIndex(message => message.turnBoundary);
  if (boundary < 1) return original;
  // Responses hoists every system message into instructions. Keep turn data in input.
  const role = endpoint.apiStyle === "RESPONSES" ? "developer" : "system";
  return [{ ...first, content: base }, ...original.slice(1, boundary),
    { role, content: dynamic }, ...original.slice(boundary)];
}

export function cacheMetrics(inputTokens: number, cached: number | undefined) {
  const valid = cached !== undefined && Number.isSafeInteger(cached) && cached >= 0 && cached <= inputTokens;
  return {
    status: cached === undefined ? "unreported" : !valid ? "invalid" : cached > 0 ? "hit" : "miss",
    inputTokens, cachedTokens: valid ? cached : null,
    hitRatio: valid && inputTokens > 0 ? cached / inputTokens : null,
  };
}

type Snapshot = { model: string; provider: number; style: string; tools: number;
  instructions: number; items: number[] };
// Best effort within one warm Worker. No prompts, keys or fingerprints are logged.
const initialTurns = new Map<string, { version: number; expires: number; snapshot: Snapshot }>();

export class PromptTrace {
  private previous?: Snapshot;
  constructor(private readonly scope?: string, private readonly version = 0) {}

  async routingKey(endpoint: AgentModelEndpoint) {
    if (!this.scope || !endpoint.context?.promptCacheKey || endpoint.context.cacheLayout === false) return;
    const input = JSON.stringify(["agent-v1", this.scope, endpoint.providerId, endpoint.model, endpoint.apiStyle]);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  }

  compare(endpoint: AgentModelEndpoint, payload: {
    messages?: unknown[]; input?: unknown[]; tools?: unknown[]; instructions?: string;
  }) {
    let before = this.previous;
    const withinTurn = !!before;
    const current = { model: endpoint.model, provider: endpoint.providerId, style: endpoint.apiStyle,
      tools: fingerprint(payload.tools ?? []), instructions: fingerprint(payload.instructions ?? ""),
      items: (payload.messages ?? payload.input ?? []).map(fingerprint) };
    if (!before && this.scope) {
      const now = Date.now();
      const saved = initialTurns.get(this.scope);
      if (saved && saved.expires > now && saved.version + 1 === this.version) before = saved.snapshot;
      if (!saved || saved.expires <= now || saved.version < this.version) {
        initialTurns.delete(this.scope);
        if (initialTurns.size >= 128) initialTurns.delete(initialTurns.keys().next().value!);
        initialTurns.set(this.scope, { version: this.version, expires: now + 600_000,
          snapshot: { ...current, items: current.items.slice(0, 256) } });
      }
    }
    this.previous = current;
    if (!before) return { comparison: "first" };
    let sameItems = 0;
    while (sameItems < before.items.length && before.items[sameItems] === current.items[sameItems]) sameItems++;
    return { comparison: withinTurn ? "previous" : "previous-turn", previousItems: before.items.length, sameItems,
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
export async function promptRejection(response: Response): Promise<false | "key" | "layout"> {
  if (![400, 422].includes(response.status) || !response.body) return false;
  const reader = response.body.getReader();
  try {
    const { value } = await reader.read();
    const reason = new TextDecoder().decode(value?.subarray(0, 4096));
    if (/\bprompt_cache_key\b/i.test(reason)) return "key";
    return /\bdeveloper\b|\bsystem (?:message|role)|\b(?:messages|input)\W*\d+\W+role\b|\bunsupported (?:message )?role\b/i.test(reason) ? "layout" : false;
  } finally {
    void reader.cancel().catch(() => console.warn("agent.model.rejection-stream-cancel-failed"));
  }
}
