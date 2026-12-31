import type { AgentModelContext, AgentModelEndpoint } from "../interfaces/agent-model-gateway.js";
import type { AgentAttachmentReference, AgentAttachmentModelContext } from "../interfaces/agent-attachment.js";
import type { AgentModelToolCall } from "./agent-tool-batch.js";
import { articleExcerpt, presentationSceneProjector, receipt } from "./agent-tool-projection.js";

export interface AgentInputMessage {
  role: string;
  content: string;
  attachments?: Array<AgentAttachmentReference & { model?: AgentAttachmentModelContext }>;
  toolCalls?: AgentModelToolCall[];
  responseHistory?: import("./agent-response-history.js").ResponseHistory;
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
  /** Recomputed for this request only. Never reconstruct old memory or spending authority. */
  cacheTurn?: string;
  turnClock?: string;
  sentAt?: string;
  messageRun?: number;
  receiptRun?: number;
  historyReceipt?: boolean;
  receiptGroups?: { run: number; content: string; compactContent: string }[];
  recoveredSteps?: boolean;
  presentationTurn?: boolean;
  presentationPolicyEnd?: boolean;
  compactPreviewIds?: number[];
  reviewEvidence?: "current" | "superseded";
  presentationRead?: boolean;
  timeZone?: string;
  cacheState?: string;
  turnBoundary?: boolean;
}

export const DEFAULT_CONTEXT: AgentModelContext = { window: 128_000, output: 8_192, semantic: false };
export const LARGE_MODEL_CONTEXT: AgentModelContext = { window: 1_050_000, output: 128_000, semantic: true };

export interface ContextScaleBudgets {
  recentMessageLimit: number;
  compaction: {
    messageThreshold: number;
    charThreshold: number;
    tailMaxMessages: number;
    tailCharBudget: number;
    singleTailMessageCap: number;
    maxSummaryChars: number;
    summarizerTimeoutMs: number;
    summarizerPerMessageChars: number;
    digestLimits?: { maxTextChars: number; maxItemsPerSection: number; maxQuoteChars: number };
  };
  attachmentText: { perFile: number; total: number };
  maxAnswerChars: number;
  maxToolArgumentChars: number;
}

const STANDARD_BUDGETS: ContextScaleBudgets = {
  recentMessageLimit: 40,
  compaction: {
    messageThreshold: 36,
    charThreshold: 60_000,
    tailMaxMessages: 17,
    tailCharBudget: 55_000,
    singleTailMessageCap: 60_000,
    maxSummaryChars: 3_200,
    summarizerTimeoutMs: 5_000,
    summarizerPerMessageChars: 1_200,
  },
  attachmentText: { perFile: 30_000, total: 60_000 },
  maxAnswerChars: 200_000,
  maxToolArgumentChars: 75_000,
};

const LARGE_WINDOW_BUDGETS: ContextScaleBudgets = {
  recentMessageLimit: 160,
  compaction: {
    messageThreshold: 140,
    charThreshold: 400_000,
    tailMaxMessages: 60,
    tailCharBudget: 260_000,
    singleTailMessageCap: 180_000,
    maxSummaryChars: 16_000,
    summarizerTimeoutMs: 15_000,
    summarizerPerMessageChars: 2_400,
    digestLimits: { maxTextChars: 16_000, maxItemsPerSection: 10, maxQuoteChars: 320 },
  },
  attachmentText: { perFile: 180_000, total: 360_000 },
  maxAnswerChars: 320_000,
  maxToolArgumentChars: 200_000,
};

export function contextBudgetsFor(context?: AgentModelContext): ContextScaleBudgets {
  return (context?.window ?? DEFAULT_CONTEXT.window) >= 500_000 ? LARGE_WINDOW_BUDGETS : STANDARD_BUDGETS;
}

function builtinContextForModel(model: string): AgentModelContext {
  return /^gpt-6(?:\.|-|$)/i.test(model.trim()) ? LARGE_MODEL_CONTEXT : DEFAULT_CONTEXT;
}

export function contextFor(raw: string | undefined, model: string): AgentModelContext {
  const base = builtinContextForModel(model);
  if (!raw) return base;
  try {
    const config = JSON.parse(raw);
    const prefixRules = config && typeof config === "object" && !Array.isArray(config)
      ? Object.entries(config as Record<string, unknown>)
        .filter(([pattern, val]) => pattern.length > 1 && pattern.endsWith("*")
          && model.startsWith(pattern.slice(0, -1)) && val && typeof val === "object" && !Array.isArray(val))
        .sort(([a], [b]) => a.length - b.length)
        .map(([, val]) => val as Record<string, unknown>)
      : [];
    const value = Object.assign({}, base, config?.["*"], ...prefixRules, config?.[model]);
    const window = Number.isSafeInteger(value.window) && value.window >= 4096 && value.window <= 2_000_000
      ? value.window : base.window;
    const output = Number.isSafeInteger(value.output) && value.output >= 256 && value.output <= window / 2
      ? value.output : Math.min(base.output, Math.floor(window / 4));
    return { window, output, semantic: value.semantic === true,
      ...(typeof value.nativeToolHistory === "boolean" ? {nativeToolHistory: value.nativeToolHistory} : {}),
      ...(value.promptCacheKey === true ? { promptCacheKey: true } : {}),
      ...(typeof value.cacheLayout === "boolean" ? { cacheLayout: value.cacheLayout } : {}) };
  } catch { return base; }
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

export function estimatePromptTokens(endpoint: AgentModelEndpoint, messages: AgentInputMessage[], tools: unknown): {
  estimated: number;
  limit: number;
} {
  const config = endpoint.context ?? DEFAULT_CONTEXT;
  const limit = config.window - config.output - Math.ceil(config.window * 0.05);
  const factor = factors.get(key(endpoint)) ?? 1;
  const responses = endpoint.apiStyle === "RESPONSES";
  const schema = estimateText(JSON.stringify(tools ?? [])) + 24;
  // Optional review images must never trigger destructive mid-loop compaction.
  // prepareContext still counts every image retained for the actual candidate.
  const raw = messages.reduce((sum, message) => sum + measureMessage(
    message.reviewEvidence === "superseded" ? { ...message, attachments: undefined } : message, responses).total, schema);
  return { estimated: Math.ceil(raw * factor), limit };
}

/** Budget each candidate separately. No mutation of persisted messages, pending arguments or fallback inputs. */
export function prepareContext(endpoint: AgentModelEndpoint, original: AgentInputMessage[], tools: unknown, summary = false,
  cachedDeck = false) {
  const config = endpoint.context ?? DEFAULT_CONTEXT;
  const summaryCap = config.window >= 500_000 ? 4096 : 1536;
  const output = summary ? Math.min(summaryCap, config.output) : config.output;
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
  // Drop superseded visuals before spending the history or tool evidence budget.
  for (let i = 0; i < messages.length && (!cachedDeck || estimate() > target); i++) {
    const m = messages[i];
    if (m.reviewEvidence === "superseded" && m.attachments?.length) replace(i, { ...m, attachments: undefined });
  }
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
  if (cachedDeck) {
    const project = presentationSceneProjector();
    messages.forEach((message, i) => {
      if (!message.presentationRead || message.role !== "tool" || omitted.has(i) || message.content === message.compactContent) return;
      const content = project(message.content);
      if (content) replace(i, { ...message, content });
    });
  }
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
