import { fetchWithServiceBinding } from "@dinqor/worker-runtime";
import type { PlatformEnvironment } from "../interfaces/platform-environment.js";
import type { WechatMpAiReplyInput, WechatMpAiReplyPort } from "../interfaces/wechat-mp-port.js";

interface ModelCandidate {
  providerId: number;
  baseUrl: string;
  apiKey: string;
  model: string;
  apiStyle: "CHAT_COMPLETIONS" | "RESPONSES";
}

interface InFlightReply {
  promise: Promise<string | null>;
  expiresAt: number;
}

const WECHAT_PASSIVE_REPLY_BUDGET_MS = 4_200;
const CORE_PRECHECK_TIMEOUT_MS = 1_500;
const CORE_CHARGE_TIMEOUT_MS = 1_500;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_REPLY_CHARS = 600;
const DEDUP_TTL_MS = 30_000;
const DEDUP_MAX_SIZE = 256;

const recentReplies = new Map<string, InFlightReply>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonNegativeInteger(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function isAllowedEndpoint(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" || parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  } catch {
    return false;
  }
}

function parseCandidate(value: unknown): ModelCandidate | null {
  if (!isRecord(value)) return null;
  if (typeof value.providerId !== "number" || !Number.isSafeInteger(value.providerId)
    || typeof value.baseUrl !== "string" || !isAllowedEndpoint(value.baseUrl)
    || typeof value.apiKey !== "string" || !value.apiKey.trim()
    || typeof value.model !== "string" || !value.model.trim()) {
    return null;
  }
  return {
    providerId: value.providerId,
    baseUrl: value.baseUrl.trim().replace(/\/+$/, ""),
    apiKey: value.apiKey.trim(),
    model: value.model.trim(),
    apiStyle: value.apiStyle === "CHAT_COMPLETIONS" ? "CHAT_COMPLETIONS" : "RESPONSES",
  };
}

function extractModelText(body: Record<string, unknown>, chat: boolean): string {
  if (chat) {
    const choices = body.choices;
    const first = Array.isArray(choices) && isRecord(choices[0]) ? choices[0] : null;
    const message = first && isRecord(first.message) ? first.message : null;
    const content = message?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content.filter(isRecord).map((part) => typeof part.text === "string" ? part.text : "").join("");
    }
    return "";
  }
  if (typeof body.output_text === "string") return body.output_text;
  const output = Array.isArray(body.output) ? body.output : [];
  return output.flatMap((item) => isRecord(item) && Array.isArray(item.content) ? item.content : [])
    .filter(isRecord)
    .map((part) => typeof part.text === "string" ? part.text : "")
    .join("");
}

function extractUsage(body: Record<string, unknown>, chat: boolean) {
  const raw = isRecord(body.usage) ? body.usage : {};
  const details = isRecord(chat ? raw.prompt_tokens_details : raw.input_tokens_details)
    ? (chat ? raw.prompt_tokens_details : raw.input_tokens_details) as Record<string, unknown>
    : {};
  return {
    inputTokens: nonNegativeInteger(chat ? raw.prompt_tokens : raw.input_tokens),
    cachedTokens: nonNegativeInteger(details.cached_tokens),
    outputTokens: nonNegativeInteger(chat ? raw.completion_tokens : raw.output_tokens),
  };
}

function normalizeWechatPlainText(raw: string): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```\w*\n?/g, "").replace(/```/g, ""))
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > MAX_REPLY_CHARS ? `${cleaned.slice(0, MAX_REPLY_CHARS - 1)}…` : cleaned;
}

function pruneDeduplicationCache(now: number): void {
  for (const [key, entry] of recentReplies) {
    if (entry.expiresAt <= now) recentReplies.delete(key);
  }
  while (recentReplies.size >= DEDUP_MAX_SIZE) {
    const oldest = recentReplies.keys().next().value;
    if (oldest === undefined) break;
    recentReplies.delete(oldest);
  }
}

/**
 * Resolves managed AI models and owner billing through Core to answer WeChat Official Account
 * follower messages within WeChat's 5-second passive reply window.
 */
export class CoreWechatAiReplyMapper implements WechatMpAiReplyPort {
  private readonly fetcher: typeof fetch;

  constructor(
    private readonly env: PlatformEnvironment,
    fetcher: typeof fetch = fetch.bind(globalThis),
    private readonly budgetMs = WECHAT_PASSIVE_REPLY_BUDGET_MS,
  ) {
    this.fetcher = fetcher === fetch ? fetch.bind(globalThis) : fetcher;
  }

  async generateReply(input: WechatMpAiReplyInput): Promise<string | null> {
    const dedupKey = `${input.appId}:${input.msgId}`;
    const now = Date.now();
    pruneDeduplicationCache(now);
    const cached = recentReplies.get(dedupKey);
    if (cached && cached.expiresAt > now) {
      return cached.promise;
    }

    const promise = this.executeReply(input).catch(() => null);
    recentReplies.set(dedupKey, { promise, expiresAt: now + DEDUP_TTL_MS });
    return promise;
  }

  private async executeReply(input: WechatMpAiReplyInput): Promise<string | null> {
    const startedAt = Date.now();
    const base = this.env.CORE_SERVICE_URL?.trim();
    const token = this.env.CORE_SERVICE_TOKEN;
    if (!base || !token || !isAllowedEndpoint(base)) return null;

    const [available, candidates] = await Promise.all([
      this.ensurePointsAvailable(base, token, input.userId),
      this.fetchModelCandidates(base, token),
    ]);
    if (!available || candidates.length === 0) return null;

    const candidate = candidates[0]!;
    const elapsed = Date.now() - startedAt;
    const remainingMs = this.budgetMs - elapsed;
    if (remainingMs < 600) return null;

    const customPrompt = input.systemPrompt?.trim().slice(0, 1_000) ?? "";
    const instruction = [
      `你是微信公众号「${input.accountNickname || input.appId}」的智能助手，正在直接回复读者的公众号私信。`,
      "回复要求：",
      "1. 使用自然亲切的纯文本作答，不要输出 Markdown 标题符号（#）、加粗星号（**）或代码块反引号，便于微信聊天窗口直接阅读。",
      "2. 回答简明扼要、重点突出，总字数控制在 280 字以内。",
      ...(customPrompt ? [`\n公众号主理人补充设定：\n${customPrompt}`] : []),
    ].join("\n");

    const userText = input.userMessage.trim().slice(0, 1_000);
    if (!userText) return null;

    const chat = candidate.apiStyle === "CHAT_COMPLETIONS";
    const endpoint = `${candidate.baseUrl}${chat ? "/chat/completions" : "/responses"}`;
    const requestPayload = chat
      ? {
          model: candidate.model,
          stream: false,
          max_tokens: 450,
          messages: [
            { role: "system", content: instruction },
            { role: "user", content: userText },
          ],
        }
      : {
          model: candidate.model,
          store: false,
          max_output_tokens: 450,
          instructions: instruction,
          input: userText,
        };

    const fetcher = this.fetcher;
    const response = await fetcher(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${candidate.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(requestPayload),
      redirect: "manual",
      signal: AbortSignal.timeout(remainingMs),
    });
    if (!response.ok) return null;

    const raw = await response.text();
    if (new TextEncoder().encode(raw).byteLength > MAX_RESPONSE_BYTES) return null;
    const body: unknown = JSON.parse(raw);
    if (!isRecord(body) || isRecord(body.error)) return null;

    const reply = normalizeWechatPlainText(extractModelText(body, chat));
    if (!reply) return null;

    const usage = extractUsage(body, chat);
    const safeMsgId = input.msgId.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 72) || String(Date.now());
    await this.chargeTokensQuietly(base, token, {
      userId: input.userId,
      bizType: "wechat-mp-reply",
      bizKey: `wechat-mp-msg:${input.appId}:${safeMsgId}`.slice(0, 128),
      bizRef: input.appId,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedTokens: usage.cachedTokens,
      model: candidate.model,
      remark: "微信公众号粉丝私信 AI 回复",
    });

    return reply;
  }

  private async ensurePointsAvailable(base: string, token: string, userId: number): Promise<boolean> {
    try {
      const response = await fetchWithServiceBinding(this.env.CORE_SERVICE, new URL("/internal/agent/billing/ensure-available", base), {
        method: "POST",
        headers: { "content-type": "application/json", "x-dinqor-service-token": token },
        body: JSON.stringify({ userId }),
        redirect: "manual",
        signal: AbortSignal.timeout(Math.min(CORE_PRECHECK_TIMEOUT_MS, this.budgetMs)),
      }, this.fetcher);
      if (!response.ok) return false;
      const body: unknown = await response.json();
      return isRecord(body) && body.code === 200;
    } catch {
      return false;
    }
  }

  private async fetchModelCandidates(base: string, token: string): Promise<ModelCandidate[]> {
    try {
      const response = await fetchWithServiceBinding(this.env.CORE_SERVICE, new URL("/internal/agent/model-config", base), {
        method: "POST",
        headers: { "content-type": "application/json", "x-dinqor-service-token": token },
        body: "{}",
        redirect: "manual",
        signal: AbortSignal.timeout(Math.min(CORE_PRECHECK_TIMEOUT_MS, this.budgetMs)),
      }, this.fetcher);
      if (!response.ok) return [];
      const body: unknown = await response.json();
      if (!isRecord(body) || !Array.isArray(body.candidates)) return [];
      return body.candidates.map(parseCandidate).filter((item): item is ModelCandidate => item !== null);
    } catch {
      return [];
    }
  }

  private async chargeTokensQuietly(base: string, token: string, payload: Record<string, unknown>): Promise<void> {
    try {
      await fetchWithServiceBinding(this.env.CORE_SERVICE, new URL("/internal/agent/billing/charge-tokens", base), {
        method: "POST",
        headers: { "content-type": "application/json", "x-dinqor-service-token": token },
        body: JSON.stringify(payload),
        redirect: "manual",
        signal: AbortSignal.timeout(CORE_CHARGE_TIMEOUT_MS),
      }, this.fetcher);
    } catch {
      // Never fail a completed WeChat passive XML reply if post-response billing telemetry times out.
    }
  }
}
