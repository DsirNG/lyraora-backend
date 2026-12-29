import { isEffort as isProviderEffort, type Effort } from "@dinqor/worker-runtime/reasoning";

// Ultra is an Agent orchestration mode. Provider configuration remains wire values only.
export type ReasoningMode = boolean | Effort | "ultra";
export function isEffort(value: unknown): value is Effort | "ultra" {
  return value === "ultra" || isProviderEffort(value);
}

export function supportsUltra(item: { model: string; reasoningEfforts?: readonly Effort[] }): boolean {
  const model = item.model.trim().toLowerCase().replace(/^openai\//, "").replace(/-\d{4}-\d{2}-\d{2}$/, "");
  return !!item.reasoningEfforts?.includes("max") &&
    /^gpt-6(?:(?:\.2|\.3)?-astra|(?:\.1|\.2)-sol)$/.test(model);
}

/** Re-check on every candidate, including stale client preferences and failover. */
export function endpointEffort(requested: ReasoningMode, allowed?: readonly Effort[]): Effort | undefined {
  if (!requested) return undefined;
  const level = requested === true ? "medium" : requested === "ultra" ? "max" : requested;
  if (!allowed || allowed.includes(level)) return level;
  if (allowed.length === 1) return allowed[0];
  return allowed.includes("medium") ? "medium" : undefined;
}
