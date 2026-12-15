import type { AgentMemoryRepository, AgentMemoryRow } from "../interfaces/agent-memory-repository.js";

export const MAX_MEMORIES = 200;
const RECALL_LIMIT = 8;
const CONTEXT_LIMIT = 12;
const MAX_CONTENT_LENGTH = 2000;
const MAX_KEY_LENGTH = 120;
const MAX_TAGS_LENGTH = 300;
const KINDS = new Set(["PROFILE", "PREFERENCE", "FACT", "PROJECT", "LESSON"]);
const RESIDENT_KINDS = new Set(["PROFILE", "PREFERENCE", "LESSON"]);

const LOW_INFO_FOLLOWUP = /^(?:继续|接着|再来|下一步|执行下一步|然后呢|好的?|可以[的啊]?|行|嗯+|明白|收到|开始[吧]?|ok|okay|yes|sure|continue|next|go\s+ahead)[，,。.!！？?\s]*$/i;

const SENSITIVE_MEMORY_PATTERNS: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{12,}/i,
  /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /(?:AKIA|ASIA)[0-9A-Z]{16}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /glpat-[A-Za-z0-9_-]{16,}/,
  /AIza[0-9A-Za-z_-]{30,}/,
  /(?:rk|pk)_(?:live|test)_[0-9A-Za-z]{16,}/,
  /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /(?:password|passwd|pwd|api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret)\s*[:=]\s*\S+/i,
  /\bbearer\s+[A-Za-z0-9._-]{12,}/i,
  /(?:密码|密钥|口令|私钥|访问令牌)\s*(?:是|为|[:：=])\s*\S+/,
  /(?:^|[^\d])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?:$|[^\d])/,
  /(?:(?:手机|电话|联系方式|phone|mobile|tel)\s*[:：=]?\s*(?:\+?86[-\s]?)?1[3-9]\d{9}|\+86[-\s]?1[3-9]\d{9})/i,
];

/** Shared secret and PII detector enforced across explicit `remember`, HTTP API, and background self-learning. */
export function containsSensitiveMemoryContent(text: string): boolean {
  if (!text) return false;
  return SENSITIVE_MEMORY_PATTERNS.some((pattern) => pattern.test(text));
}

export class AgentMemoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentMemoryError";
  }
}

function compareDate(left: string | null, right: string | null): number {
  if (left === null && right === null) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  return left.localeCompare(right);
}

function normalizeTerms(query: string): string[] {
  const trimmed = query.trim();
  if (!trimmed || LOW_INFO_FOLLOWUP.test(trimmed)) return [];
  const terms: string[] = [];
  const tokens = trimmed.toLowerCase().match(/[\p{Script=Han}\p{L}\p{N}]+/gu) ?? [];
  for (const token of tokens) {
    if (LOW_INFO_FOLLOWUP.test(token)) continue;
    if (/\p{Script=Han}/u.test(token)) {
      const points = Array.from(token);
      if (points.length === 1) terms.push(token);
      else for (let index = 0; index + 1 < points.length; index++) terms.push(points[index] + points[index + 1]);
    } else if (token.length >= 2) {
      terms.push(token);
    }
  }
  return terms;
}

function evaluateRelevance(row: AgentMemoryRow, terms: string[]): { score: number; matchedQueryTerm: boolean } {
  const resident = RESIDENT_KINDS.has(row.kind);
  if (terms.length === 0) {
    const fallback = row.kind === "LESSON" ? 3 : resident ? 2 : row.kind === "PROJECT" ? 1 : 0;
    return { score: fallback, matchedQueryTerm: false };
  }
  const tagText = (row.tags ?? "").toLowerCase();
  const haystack = `${row.memoryKey} ${tagText} ${row.content}`.toLowerCase();
  let termScore = 0;
  for (const term of terms) {
    if (tagText && tagText.includes(term)) termScore += term.length * 2;
    else if (haystack.includes(term)) termScore += term.length;
  }
  const residentBoost = resident ? (termScore > 0 && row.kind === "LESSON" ? 2 : 1) : 0;
  return { score: termScore + residentBoost, matchedQueryTerm: termScore > 0 };
}

function limitedText(value: string | null | undefined, length: number): string {
  const normalized = (value ?? "").trim();
  return normalized.length <= length ? normalized : `${normalized.slice(0, length)}…`;
}

export class AgentMemoryService {
  constructor(private readonly repository: AgentMemoryRepository) {}

  /** Persists the owned media reference used by later assistant-portrait lookups. */
  async saveAssistantPortrait(userId: number, assetId: number, conversationId: number) {
    if (!Number.isSafeInteger(assetId) || assetId < 1) throw new AgentMemoryError("助手形象图片素材 ID 无效");
    return this.remember(userId, "assistant-portrait", "PROFILE", `assetId: ${assetId}`, conversationId);
  }

  async remember(
    userId: number,
    memoryKey: string,
    kind: string,
    content: string,
    conversationId: number | null,
    tags = "",
    sourceRunVersion?: number,
  ) {
    const key = this.normalizeKey(memoryKey);
    const body = content.trim();
    if (!key) throw new AgentMemoryError("记忆需要 memoryKey");
    if (!body) throw new AgentMemoryError("记忆需要 content");
    if (body.length > MAX_CONTENT_LENGTH) throw new AgentMemoryError(`单条记忆不能超过 ${MAX_CONTENT_LENGTH} 个字符`);
    if (containsSensitiveMemoryContent(`${key} ${body} ${tags}`)) {
      throw new AgentMemoryError("出于安全考虑，不能将密钥、口令或敏感证件信息写入长期记忆");
    }
    const normalizedKind = KINDS.has(kind.trim().toUpperCase()) ? kind.trim().toUpperCase() : "FACT";
    const normalizedTags = tags.trim().replace(/\s+/g, " ").slice(0, MAX_TAGS_LENGTH);
    const row = await this.repository.upsert({
      userId,
      memoryKey: key,
      kind: normalizedKind,
      content: body,
      ...(normalizedTags ? { tags: normalizedTags } : {}),
      sourceConversationId: conversationId,
      ...(sourceRunVersion !== undefined ? { sourceRunVersion } : {}),
    });
    if (!row) throw new AgentMemoryError("长期记忆保存失败");
    return row;
  }

  async forget(userId: number, memoryKey: string, conversationId?: number): Promise<boolean> {
    const key = this.normalizeKey(memoryKey);
    if (!key) throw new AgentMemoryError("删除记忆需要 memoryKey");
    return this.repository.delete(userId, key, conversationId);
  }

  async recall(userId: number, query: string, limit = RECALL_LIMIT, conversationId?: number): Promise<AgentMemoryRow[]> {
    const all = await this.repository.list(userId, MAX_MEMORIES, conversationId);
    if (all.length === 0) return [];
    const maxCap = Math.max(RECALL_LIMIT, CONTEXT_LIMIT);
    const size = Math.max(1, Math.min(maxCap, Number.isSafeInteger(limit) ? limit : RECALL_LIMIT));
    const terms = normalizeTerms(query);
    const ranked = all.map((row) => ({ row, ...evaluateRelevance(row, terms) }))
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score
        || compareDate(right.row.updatedAt, left.row.updatedAt));
    const selected = ranked.slice(0, size);
    const recalled = selected.map((entry) => entry.row);
    const matchedIds = selected.filter((entry) => entry.matchedQueryTerm).map((entry) => entry.row.id);
    if (matchedIds.length > 0) {
      try {
        await this.repository.markRecalled(userId, matchedIds, new Date().toISOString());
      } catch {
        // Recall remains available when its secondary hit counter cannot be updated.
      }
    }
    return recalled;
  }

  /** Only explicit assistant-portrait references are eligible; unrelated user pictures are excluded. */
  async savedPortraitAssetIds(userId: number): Promise<number[]> {
    const rows = await this.repository.list(userId, MAX_MEMORIES);
    const ids: number[] = [];
    for (const row of rows.filter((row) => row.userId === userId)
      .sort((a, b) => compareDate(b.updatedAt, a.updatedAt))) {
      if (!/assistant[-_ ]?(?:portrait|avatar|image|appearance)|ai[-_ ]?(?:portrait|avatar|image)|persona|(?:助手|AI|人工智能|你自己|自身).{0,12}(?:形象|照片|头像)/i.test(`${row.memoryKey} ${row.content}`)) continue;
      for (const match of row.content.matchAll(/(?:["']?(?:assetId|mediaAssetId|asset_id)["']?\s*[:=：]\s*|素材(?:ID|编号|id)\s*[:：=]?\s*)(\d+)/g)) {
        const id = Number(match[1]);
        if (Number.isSafeInteger(id) && id > 0 && !ids.includes(id)) ids.push(id);
      }
    }
    return ids;
  }

  async listSummary(userId: number, limit = MAX_MEMORIES, conversationId?: number): Promise<AgentMemoryRow[]> {
    const bounded = Math.max(1, Math.min(MAX_MEMORIES, Number.isSafeInteger(limit) ? limit : MAX_MEMORIES));
    return this.repository.list(userId, bounded, conversationId);
  }

  async context(userId: number, query: string, conversationId?: number): Promise<string> {
    const memories = await this.recall(userId, query, CONTEXT_LIMIT, conversationId);
    if (memories.length === 0) return "";
    let budget = 6_000;
    const lines: string[] = [];
    for (const memory of memories) {
      const line = `- [${memory.kind} ${memory.memoryKey}] ${limitedText(memory.content, 600)}`;
      if (budget - line.length < 0) break;
      budget -= line.length;
      lines.push(line);
    }
    return lines.join("\n");
  }

  async executeRemember(userId: number, conversationId: number, args: unknown) {
    const input = this.record(args);
    const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "upsert";
    const memoryKey = typeof input.memoryKey === "string" ? input.memoryKey : "";
    if (action === "delete") {
      const removed = await this.forget(userId, memoryKey, conversationId);
      return {
        data: { ok: true, action: "delete", removed },
        answer: removed ? `已删除长期记忆「${this.normalizeKey(memoryKey)}」。`
          : `没有找到长期记忆「${this.normalizeKey(memoryKey)}」，我没有删除任何内容。`,
      };
    }
    if (action !== "upsert") throw new AgentMemoryError("记忆操作格式不正确");
    const kind = typeof input.kind === "string" ? input.kind : "FACT";
    const content = typeof input.content === "string" ? input.content : "";
    const tags = typeof input.tags === "string" ? input.tags : "";
    const saved = await this.remember(userId, memoryKey, kind, content, conversationId, tags);
    return {
      data: { ok: true, action: "upsert", memoryKey: saved.memoryKey, kind: saved.kind },
      answer: `已记住「${saved.memoryKey}」。我会在后续对话中参考。`,
    };
  }

  async executeRecall(userId: number, args: unknown, conversationId?: number) {
    const input = this.record(args);
    const query = typeof input.query === "string" ? input.query : "";
    const limit = typeof input.limit === "number" ? input.limit : RECALL_LIMIT;
    const memories = await this.recall(userId, query, limit, conversationId);
    const items = memories.map((memory) => ({
      memoryKey: memory.memoryKey,
      kind: memory.kind,
      content: memory.content,
      updatedAt: memory.updatedAt,
    }));
    const answer = items.length === 0
      ? "长期记忆里没有相关记录。我可以在你说明后帮你记下来。"
      : items.map((item) => `- [${item.kind} ${item.memoryKey}] ${item.content}`).join("\n");
    return { data: { ok: true, matched: items.length, items }, answer };
  }

  private record(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : {};
  }

  private normalizeKey(value: string): string {
    return value.trim().toLowerCase().replace(/\s+/g, "-").slice(0, MAX_KEY_LENGTH);
  }
}
