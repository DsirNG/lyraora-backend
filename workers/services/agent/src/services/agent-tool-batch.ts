import type { AgentLanguagePreferences } from "./response-language.js";

export interface AgentModelToolCall {
  callId?: string;
  name: string;
  arguments: string;
}

export function journalIdentity(conversationId: number, runVersion: number, action: PlannedAction): string {
  return action.call.name === "blog_generate"
    ? `agent-${conversationId}-${runVersion}-${action.invocationId}` : action.invocationId;
}

/** Reject unavailable or undecodable batch members before dispatching the first
 * action. Policy is evaluated again on each resume, not restored from a model reply. */
export function checkToolBatch(calls: AgentModelToolCall[], registry: { has(name: string): boolean }) {
  for (const call of calls) {
    if (!registry.has(call.name)) return "模型请求了当前会话不可用的工具";
    try {
      const value: unknown = JSON.parse(call.arguments);
      if (!value || typeof value !== "object" || Array.isArray(value)) return "模型返回的工具参数格式不正确";
    } catch { return "模型返回的工具参数格式不正确"; }
  }
  return null;
}

export interface PlannedAction {
  call: AgentModelToolCall;
  readOnly: boolean;
  invocationId: string;
}

/** Persist the validated order and the run-wide limits, not the prompt, model credentials or signed URLs from prior results. */
export interface ToolBatchCheckpoint {
  schema: 1;
  segment?: number;
  routing?: {groups:string[];focus?:string;selected?:string;preferred?:string[]};
  reviewsUsed?: number;
  unfinishedSteps?: number;
  visualEdits?: number;
  // Numeric source coordinates only. Never checkpoint excerpts or signed links.
  projectPages?: string[];
  idleCalls?: number;
  idleSegments?: number;
  subtaskOffset?: number;
  subtaskBatchTotal?: number;
  decisionOnly?: boolean;
  acknowledgedFailures?: string[];
  deliveries?: import("./agent-delivery-review.js").DeliverySnapshot;
  recovery?: import("./agent-result-review.js").FailureState[];
  actions: PlannedAction[];
  signatures: string[];
  callsExecuted: number;
  mutationRevision: number;
  deepThinking: boolean;
  language: AgentLanguagePreferences;
}

export function readToolBatch(raw: string): ToolBatchCheckpoint {
  const value = JSON.parse(raw) as ToolBatchCheckpoint;
  if (value?.schema !== 1 || !Array.isArray(value.actions) || !Array.isArray(value.signatures)
    || (value.projectPages !== undefined && (!Array.isArray(value.projectPages) || value.projectPages.length > 512
      || !value.projectPages.every(key => typeof key === "string" && /^[hmfiadst]:\d+:\d+$/.test(key))))
    || [value.segment,value.idleCalls,value.idleSegments,value.subtaskOffset,value.subtaskBatchTotal].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0))
    || (value.decisionOnly !== undefined && (value.decisionOnly !== true || value.actions.length !== 0 || !value.segment))
    || (value.acknowledgedFailures !== undefined && (!Array.isArray(value.acknowledgedFailures) || !value.acknowledgedFailures.every(id => typeof id === "string")))
    || !Number.isSafeInteger(value.callsExecuted) || value.callsExecuted < value.actions.length
    || !Number.isInteger(value.mutationRevision) || value.mutationRevision < 0
    || !value.actions.every(a => typeof a.invocationId === "string" && a.invocationId.length > 0
      && typeof a.call?.name === "string" && typeof a.call.arguments === "string")) {
    throw new Error("Invalid agent action checkpoint");
  }
  return value;
}

// Content creation is unique per canonical call within a run, including a redelivered turn.
// The next user turn may intentionally create another copy of the same content.
async function actionDigest(conversationId: number, runVersion: number, signature: string): Promise<string> {
  const input = new TextEncoder().encode(`${conversationId}:${runVersion}:${signature}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

export const PARALLEL_SAFE_READ_TOOLS = new Set([
  "load_tools", "query_posts", "get_blog_post", "query_media_assets", "query_plans", "query_plan_series", "query_email_reminders",
  "query_unsynced_posts", "query_platform_connections", "query_hot_topics", "query_knowledge", "recall_memory", "recall_history", "search_web",
  "read_webpage", "read_skill", "get_presentation", "delegate_subtask",
  "read_audio", "transcribe_music",
  "list_projects", "search_project_files", "read_project_file", "read_project_image",
  "search_project_media", "search_project_history", "search_project_documents", "read_project_document",
]);

/** Reuse canonical identities within one run. A new user turn can deliberately repeat the same request. */
export async function planAction(conversationId: number, runVersion: number, call: AgentModelToolCall, revision: number) {
  const readOnly = PARALLEL_SAFE_READ_TOOLS.has(call.name) || /^(?:query_|get_|list_|search_|read_|recall_)/.test(call.name);
  let normalized = call.arguments;
  try {
    normalized = JSON.stringify(JSON.parse(call.arguments), (_key, value) => value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
  } catch { /* The dispatcher reports invalid arguments. */ }
  const signature = await actionDigest(conversationId, runVersion,
    call.name + ":" + normalized + (readOnly ? `:revision:${revision}` : ""));
  const invocationId = call.name === "create_blog_draft" || call.name === "create_plan_series" ? signature : crypto.randomUUID();
  return { action: { call, readOnly, invocationId }, signature };
}
