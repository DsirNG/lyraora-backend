import type { AgentModelContext, AgentModelEndpoint } from "../interfaces/agent-model-gateway.js";
import type { AgentAttachmentReference, AgentAttachmentModelContext } from "../interfaces/agent-attachment.js";
import type { AgentModelToolCall } from "./agent-tool-batch.js";
import { articleExcerpt, receipt } from "./agent-tool-projection.js";

export interface AgentInputMessage {
  role: string;
  content: string;
  attachments?: Array<AgentAttachmentReference & { model?: AgentAttachmentModelContext }>;
  toolCalls?: AgentModelToolCall[];
  toolCallId?: string;
  reasoning?: string;
  /** Only the assembler can mark stale history. Never infer intent from role or text. */
  historical?: boolean;
  pinned?: boolean;
  compactContent?: string;
  excerptContent?: string;
  /** Main-turn projection only; never serialized as model input. */
  nativeSearch?: boolean;
  cacheBase?: string;
  turnBoundary?: boolean;
}

export const DEFAULT_CONTEXT: AgentModelContext = { window: 128_000, output: 8_192, semantic: false };
export function contextFor(raw: string | undefined, model: string): AgentModelContext {
  if (!raw) return DEFAULT_CONTEXT;
  try {
    const config = JSON.parse(raw);
    const value = { ...config?.["*"], ...config?.[model] };
    const window = Number.isSafeInteger(value.window) && value.window >= 4096 && value.window <= 2_000_000
      ? value.window : DEFAULT_CONTEXT.window;
    const output = Number.isSafeInteger(value.output) && value.output >= 256 && value.output <= window / 2
      ? value.output : Math.min(DEFAULT_CONTEXT.output, Math.floor(window / 4));
    return { window, output, semantic: value.semantic === true,
      ...(value.promptCacheKey === true ? { promptCacheKey: true } : {}),
      ...(typeof value.cacheLayout === "boolean" ? { cacheLayout: value.cacheLayout } : {}) };
  } catch { return DEFAULT_CONTEXT; }
}

/** Weighted estimate, not a tokenizer. Count CJK and punctuation separately from Latin words. */
export function estimateText(text: string): number {
  let quarters = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    quarters += code >= 128 ? 5 : code <= 32 || (code >= 48 && code <= 57)
      || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) ? 1 : 2;
  }
  return Math.ceil(quarters / 4);
}

// Isolate-local bounded EWMA. No strings from requests, credentials, conversation or user IDs.
const factors = new Map<string, number>();
const key = (e: AgentModelEndpoint) => JSON.stringify([e.providerId, e.model, e.apiStyle]);
export function observeInput(endpoint: AgentModelEndpoint, raw: number, actual: number) {
  if (!Number.isSafeInteger(actual) || actual < 1 || raw < 256) return;
  const name = key(endpoint);
  const sample = Math.min(2, Math.max(0.9, actual / raw));
  const next = 0.75 * (factors.get(name) ?? 1) + 0.25 * sample;
  if (!factors.has(name) && factors.size >= 128) factors.delete(factors.keys().next().value!);
  factors.set(name, next);
}

/** Trigger rolling compaction before adding the system prompt, schema and transient evidence.
 * The final per-candidate check below remains authoritative. */
export function historyBudget(endpoint: AgentModelEndpoint) {
  const { window, output } = endpoint.context ?? DEFAULT_CONTEXT;
  const factor = factors.get(key(endpoint)) ?? 1;
  return Math.floor((window - output - Math.ceil(window * 0.05)) * 0.55 / factor);
}

export function measureMessage(message: AgentInputMessage, responses: boolean) {
  let attachments = 0;
  for (const file of message.attachments ?? []) {
    attachments += 128 + estimateText(file.name) * 2;
    if (file.contentType.startsWith("image/")) attachments += 1536;
    else if (file.model?.text) attachments += estimateText(file.model.text);
    else if (responses && (/^application\/pdf/i.test(file.contentType) || /\.pdf$/i.test(file.name))) {
      attachments += Math.max(4096, Math.ceil(file.size / 16));
    }
  }
  const text = 12 + estimateText(message.content) + estimateText(message.reasoning ?? "")
    + (message.toolCalls ? estimateText(JSON.stringify(message.toolCalls)) + 16 * message.toolCalls.length : 0)
    + (message.toolCallId ? estimateText(message.toolCallId) + (responses ? 80 : 8) : 0);
  return { text, attachments, total: text + attachments };
}

/** Keep valid result JSON, including business IDs and failure/uncertainty flags, even at the hard cap. */
export function toolData(data: { untrustedToolResult?: unknown; results?: unknown[]; summary?: string; note?: string; skippedCalls?: number }, cap: number) {
  const full = JSON.stringify(data);
  const compactContent = JSON.stringify({ ...data, summary: undefined,
    ...(data.results ? { results: data.results.map(receipt) } : { untrustedToolResult: receipt(data.untrustedToolResult) }),
  });
  // An ID-only receipt cannot support an edit. Prefer a smaller, explicitly paged source over
  // discarding all evidence. The model never gets a made-up offset or a sliced JSON string.
  const results = data.results ?? [data.untrustedToolResult];
  const excerpts = results.map(articleExcerpt);
  const excerptContent = excerpts.some(Boolean) ? JSON.stringify({ ...data, summary: undefined,
    ...(data.results ? { results: excerpts.map((item, i) => item ?? receipt(results[i])) }
      : { untrustedToolResult: excerpts[0] }),
  }) : undefined;
  return { content: full.length <= cap ? full : excerptContent && excerptContent.length <= cap ? excerptContent : compactContent,
    compactContent, excerptContent };
}

function shortObservation(message: AgentInputMessage): string | undefined {
  if (message.compactContent) return message.compactContent;
  if (message.role !== "tool") return;
  try {
    const data = JSON.parse(message.content);
    if (data?.untrustedToolResult) return toolData(data, 0).content;
  } catch { /* Unknown formats are pinned, never slice opaque JSON. */ }
}

export class ContextOverflow extends Error {}

/** Budget each candidate separately. No mutation of persisted messages, pending arguments or fallback inputs. */
export function prepareContext(endpoint: AgentModelEndpoint, original: AgentInputMessage[], tools: unknown, summary = false) {
  const config = endpoint.context ?? DEFAULT_CONTEXT;
  const output = summary ? Math.min(1536, config.output) : config.output;
  const limit = config.window - output - Math.ceil(config.window * 0.05);
  const factor = factors.get(key(endpoint)) ?? 1;
  const responses = endpoint.apiStyle === "RESPONSES";
  const messages = original.slice();
  const schema = estimateText(JSON.stringify(tools ?? [])) + 24;
  const sizes = messages.map(m => measureMessage(m, responses));
  let raw = sizes.reduce((n, s) => n + s.total, schema);
  const estimate = () => Math.ceil(raw * factor);
  const before = estimate();
  const target = Math.floor(limit * 0.85);
  const replace = (i: number, next: AgentInputMessage) => {
    const size = measureMessage(next, responses);
    if (size.total >= sizes[i].total) return;
    raw += size.total - sizes[i].total;
    messages[i] = next;
    sizes[i] = size;
  };
  // Reduce stale observations first; keep the freshest full evidence when it fits.
  for (let i = 0; i < messages.length && estimate() > target; i++) {
    const m = messages[i];
    const short = shortObservation(m);
    if (short && i < messages.length - 1) replace(i, { ...m, content: short });
    if (m.historical && m.attachments?.length) replace(i, { ...messages[i], attachments: undefined });
  }
  // Compress only *executed* call arguments in the model projection, never the journal.
  for (let i = 0; i < messages.length && estimate() > limit; i++) {
    const m = messages[i];
    if (!m.toolCalls?.length) continue;
    const toolCalls = m.toolCalls.map(call => {
      if (call.arguments.length < 1024) return call;
      try { return { ...call, arguments: JSON.stringify(receipt(JSON.parse(call.arguments))) }; }
      catch { return call; }
    });
    replace(i, { ...m, toolCalls });
  }
  const omitted = new Set<number>();
  for (let i = 0; i < messages.length && estimate() > limit; i++) {
    const m = messages[i];
    if (!m.historical || m.pinned || m.toolCalls || m.role === "tool" || m.role === "system" || m.compactContent) continue;
    omitted.add(i);
    raw -= sizes[i].total;
  }
  if (estimate() > limit && messages.length) {
    const last = messages.at(-1)!;
    if (last.excerptContent) replace(messages.length - 1, { ...last, content: last.excerptContent });
    const short = shortObservation(last);
    if (estimate() > limit && short) replace(messages.length - 1, { ...last, content: short });
  }
  if (estimate() > limit) throw new ContextOverflow();
  const parts = { schema, system: 0, history: 0, attachments: 0, observations: 0, current: 0 };
  messages.forEach((m, i) => {
    if (omitted.has(i)) return;
    parts.attachments += sizes[i].attachments;
    const bucket = m.role === "system" || m.role === "developer" ? "system" : m.historical ? "history"
      : m.role === "tool" || m.toolCalls || m.compactContent ? "observations" : "current";
    parts[bucket] += sizes[i].text;
  });
  return { messages: messages.filter((_, i) => !omitted.has(i)),
    stats: { window: config.window, output, limit, before, estimated: estimate(), raw, factor, parts, omitted: omitted.size } };
}
