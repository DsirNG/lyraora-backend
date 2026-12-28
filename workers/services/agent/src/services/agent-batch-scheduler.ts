import { PARALLEL_SAFE_READ_TOOLS, type AgentModelToolCall } from "./agent-tool-batch.js";

function isRecord(value:unknown): value is Record<string,unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parallelism(images:boolean, subtasks:boolean) {
  return subtasks ? 3 : images ? 4 : 6;
}

export function requestCost(call: AgentModelToolCall, asyncImages:boolean): number {
  const toolName = call.name;
  if (toolName === "read_project_file") return 4;
  if (toolName === "read_project_image") return 2;
  // A PPT lookup can poll the task, then fetch up to 20 owner-scoped previews and call vision.
  // Leave headroom for the final preview read after the renderer finishes a long revision.
  if (toolName === "get_presentation") return 12;
  if (toolName === "run_python") {
    // Reserve owner lookup + staging per asset (or two inline read attempts),
    // one read per managed attachment, execution and a ZIP import + URL.
    // Use declared inputs even if the byte counters are tiny on direct transfer.
    try {
      const args = JSON.parse(call.arguments);
      const count = (ids: unknown) => Array.isArray(ids) ? Math.min(10, new Set(ids).size) : 0;
      return 3 + 2 * count(args.assetIds) + count(args.attachmentIds);
    } catch { return 3; } // Validation below still rejects malformed calls.
  }
  if (toolName === "plan_tasks" || toolName === "remember" || toolName === "recall_memory"
    || toolName === "emit_quiz" || toolName === "read_skill" || toolName === "search_tools" || toolName === "load_tools") {
    return 0;
  }
  if (toolName === "image_generate" || toolName === "image_edit") {
    if (asyncImages) return 1;
    try {
      const parsed = JSON.parse(call.arguments);
      const refs = isRecord(parsed) && Array.isArray(parsed.reference_asset_ids)
        ? Math.min(4, parsed.reference_asset_ids.length)
        : 0;
      return 4 + refs;
    } catch {
      return 4;
    }
  }
  return 1;
};

export function concurrentSafe(item: {call:AgentModelToolCall}, asyncImages:boolean, portraitRequest:boolean) {
  const name = item.call.name;
  if (PARALLEL_SAFE_READ_TOOLS.has(name)) return true;
  if (name === "image_generate" && asyncImages && !portraitRequest) return true;
  if (name === "image_edit" && asyncImages && !portraitRequest) {
    try {
      const parsed: unknown = JSON.parse(item.call.arguments);
      const source = isRecord(parsed) && typeof parsed.image_source === "string" ? parsed.image_source : "latest_uploaded";
      return source === "asset_id" || source === "latest_uploaded";
    } catch {
      return false;
    }
  }
  return false;
};

/** Persist a bounded recent history without treating its capacity as an execution limit. */
export class RecentEvidence {
  private readonly keys: Set<string>;
  revision = 0;

  constructor(previous?: string[]) { this.keys = new Set(previous); }
  [Symbol.iterator]() { return this.keys.values(); }
  get size() { return this.keys.size; }

  add(key: string) {
    if (this.keys.has(key)) return;
    if (this.keys.size >= 512) {
      const oldest = this.keys.values().next();
      if (!oldest.done) this.keys.delete(oldest.value);
    }
    this.keys.add(key);
    this.revision++;
  }
}
