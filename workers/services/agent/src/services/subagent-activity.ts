export type SubagentActivityEntry =
  | { id: string; kind: "text"; step: number; text: string }
  | {
      id: string;
      kind: "tool";
      step: number;
      tool: string;
      args?: Record<string, unknown>;
      status: "running" | "done" | "error";
      durationMs?: number;
      summary?: string;
      preview?: string;
    };

export interface SubagentActivitySnapshot {
  name?: string;
  objective: string;
  brief?: string;
  model?: string;
  reasoning?: string;
  step: number;
  maxSteps: number;
  status: "running" | "done" | "partial" | "error";
  startedAt?: string;
  durationMs?: number;
  entries: SubagentActivityEntry[];
}

export interface SubagentDeltaEvent {
  step: number;
  delta: string;
  model?: string;
  reasoning?: string;
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const SENSITIVE_ARG_KEY = /token|secret|password|authorization|cookie|key/i;

/** Compact scalar arguments for UI display inside the subagent inspector panel. */
export function compactSubtaskArgs(raw: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const compact: Record<string, unknown> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= 6 || SENSITIVE_ARG_KEY.test(key)) continue;
    if (typeof value === "string") {
      compact[key] = value.length > 160 ? `${value.slice(0, 160)}…` : value;
      count++;
    } else if (typeof value === "number" || typeof value === "boolean") {
      compact[key] = value;
      count++;
    } else if (Array.isArray(value)) {
      compact[key] = value.slice(0, 5).map((item) =>
        typeof item === "string" && item.length > 60 ? `${item.slice(0, 60)}…` : item,
      );
      count++;
    }
  }
  return count > 0 ? compact : undefined;
}

/** Strip UI-only transcript entries before returning subagent observations to the coordinator model. */
export function compactSubtaskResult(raw: unknown): Record<string, unknown> {
  if (!isPlainRecord(raw)) return {};
  const next: Record<string, unknown> = { ...raw };
  delete next.entries;
  delete next.briefPreview;
  return next;
}

/** Coalesce model token deltas so live SSE streaming stays smooth without per-token overhead. */
export function createDeltaCoalescer(
  emit: (delta: string) => void,
  options: { minChars?: number; intervalMs?: number } = {},
) {
  const minChars = options.minChars ?? 24;
  const intervalMs = options.intervalMs ?? 80;
  let buffer = "";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (!buffer) return;
    const chunk = buffer;
    buffer = "";
    emit(chunk);
  };

  const push = (delta: string) => {
    if (!delta) return;
    buffer += delta;
    if (buffer.length >= minChars) {
      flush();
      return;
    }
    if (timer === undefined) {
      timer = setTimeout(flush, intervalMs);
    }
  };

  return { push, flush };
}
