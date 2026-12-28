import { type Effort } from "@dinqor/worker-runtime/reasoning";
export { isEffort } from "@dinqor/worker-runtime/reasoning";
export type ReasoningMode = boolean | Effort;

/** Re-check on every candidate, including stale client preferences and failover. */
export function endpointEffort(requested: ReasoningMode, allowed?: readonly Effort[]): Effort | undefined {
  if (!requested) return undefined;
  const level = requested === true ? "medium" : requested;
  if (!allowed || allowed.includes(level)) return level;
  if (allowed.length === 1) return allowed[0];
  return allowed.includes("medium") ? "medium" : undefined;
}
