import type { PresentationNamespace, PresentationPort, PresentationView } from "../interfaces/agent-presentation.js";
import { parsePresentationDeck, PresentationError } from "../services/agent-presentation-validation.js";
import { normalizePresentationId } from "../services/agent-presentation-id.js";

export class DurableAgentPresentationMapper implements PresentationPort {
  constructor(private readonly namespace: PresentationNamespace) {}

  async create(userId: number, conversationId: number, key: string, input: unknown): Promise<PresentationView> {
    const deck = parsePresentationDeck(input);
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${userId}:${conversationId}:${key}`));
    const id = Array.from(new Uint8Array(hash).slice(0, 16), n => n.toString(16).padStart(2, "0")).join("");
    return this.call<PresentationView>(userId, id, "start", { conversationId, deck });
  }

  action(userId: number, id: string, action: string, input: Record<string, unknown> = {}) {
    const normalized = normalizePresentationId(id);
    if (!normalized) throw new PresentationError(400, "PPT 标识无效");
    return this.call<PresentationView>(userId, normalized, action, input);
  }

  async reviewPages(userId: number, conversationId: number, id: string, version: number, signal: AbortSignal) {
    const normalized = normalizePresentationId(id);
    if (!normalized) throw new PresentationError(400, "PPT 标识无效");
    const result = await this.call<{previews: string[]}>(userId, normalized, "review-pages", { conversationId, version },
      AbortSignal.any([signal, AbortSignal.timeout(45_000)]));
    if (!Array.isArray(result?.previews) || !result.previews.length || result.previews.length > 20)
      throw new PresentationError(502, "PPT 审稿图不完整");
    return result.previews.map(data => {
      if (typeof data !== "string" || data.length > 349528 || !data.startsWith("/9j/"))
        throw new PresentationError(502, "PPT 审稿图格式无效");
      const raw = atob(data);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      return bytes;
    });
  }

  private async call<T>(userId: number, id: string, action: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const stub = this.namespace.get(this.namespace.idFromName(`presentation:${id}`));
    const response = await stub.fetch(new Request(`https://presentation/${action}`, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ ...input, id, userId }), signal }));
    const body = await response.json() as { message?: string; data: T };
    if (!response.ok) throw new PresentationError(response.status, body.message ?? "PPT 服务暂不可用");
    return body.data;
  }
}
