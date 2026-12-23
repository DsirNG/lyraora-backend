import type { PlatformEnvironment } from "../interfaces/platform-environment.js";
import type {
  PlatformMcpBlogPort,
  PlatformMcpMediaUploadPort,
  PlatformMcpPublicationPort,
  PlatformMcpWorkspacePort,
} from "../interfaces/platform-mcp-ports.js";
import { PictureSyncError, PlatformMcpPortError } from "../interfaces/platform-mcp-ports.js";
import { fetchWithServiceBinding, resolveOutgoingServiceToken } from "@dinqor/worker-runtime";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** Calls Content's protected owner-scoped MCP article and publication contracts over HTTPS. */
export class ContentMcpMapper implements PlatformMcpBlogPort, PlatformMcpPublicationPort, PlatformMcpMediaUploadPort {
  constructor(private readonly env: PlatformEnvironment, private readonly fetcher: typeof fetch = fetch) {}

  categories(userId: number) { return this.blog({ operation: "categories", userId }); }
  list(userId: number, page: number, size: number, search: string): Promise<unknown> {
    return this.blog({ operation: "list", userId, page, size, search });
  }
  get(userId: number, postId: number): Promise<unknown> { return this.blog({ operation: "get", userId, postId }); }
  create(input: {
    userId: number; idempotencyKey: string; title: string; content: string; summary: string | null;
    categoryId: string; coverImage?: string | null; tags: string[] | null; publish: boolean;
  }): Promise<unknown> { return this.blog({ operation: "create", ...input }); }
  update(userId: number, postId: number, input: Record<string, unknown>): Promise<unknown> {
    return this.blog({ operation: "update", userId, postId, input });
  }
  linkPlatformSync(userId: number, postId: number, input: {
    platform: "csdn" | "juejin" | "wechat_mp"; externalId: string;
    url: string | null; delivery: "draft" | "published";
  }): Promise<unknown> {
    return this.blog({ operation: "link_platform_sync", userId, postId, input });
  }
  async delete(userId: number, postId: number): Promise<void> {
    await this.blog({ operation: "delete", userId, postId });
  }

  async sync(input: {
    userId: number; postId: number; platform: "csdn" | "juejin" | "wechat_mp";
    categoryId?: string | null; tagIds?: string[] | null; force?: boolean; includeSourceLink?: boolean;
    delivery?: "draft" | "published";
  }): Promise<{ platform: "csdn" | "juejin" | "wechat_mp"; externalId: string; url: string | null; delivery?: "draft" | "published" }> {
    const body = await this.post(
      `/internal/agent/publications/${input.postId}/sync/${input.platform}`,
      {
        userId: input.userId,
        postId: input.postId,
        ...(input.platform === "juejin" ? { juejinCategoryId: input.categoryId, juejinTagIds: input.tagIds } : {}),
        ...(input.delivery ? { delivery: input.delivery } : {}),
        ...(input.includeSourceLink === true ? { includeSourceLink: true } : {}),
        ...(input.force === true ? { force: true } : {}),
      },
      30_000,
    );
    if (!isObject(body) || body.platform !== input.platform || typeof body.externalId !== "string"
      || !body.externalId || (body.url !== null && body.url !== undefined && typeof body.url !== "string")) {
      throw new PlatformMcpPortError(502, "Content returned an invalid publication result");
    }
    return {
      platform: input.platform, externalId: body.externalId, url: typeof body.url === "string" ? body.url : null,
      ...(body.delivery === "draft" || body.delivery === "published" ? { delivery: body.delivery } as const : {}),
    };
  }

  async uploadImage(input: {
    userId: number;
    fileName: string;
    contentType: string;
    bytes: Uint8Array;
  }): Promise<{
    assetId: number;
    url: string;
    contentType: string;
    width: number | null;
    height: number | null;
    fileName: string;
  }> {
    const base = this.env.CONTENT_AUTOMATION_SERVICE_URL?.trim();
    const token = this.env.CONTENT_AUTOMATION_SERVICE_TOKEN;
    if (!base || !token) throw new PlatformMcpPortError(503, "Content service is not configured");
    let url: URL;
    try { url = new URL("/internal/content/media/upload-image", base); }
    catch { throw new PlatformMcpPortError(503, "Content service URL is invalid"); }
    if (url.username || url.password || url.search || url.hash
      || (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))) {
      throw new PlatformMcpPortError(503, "Content service must use HTTPS");
    }
    const body = new ArrayBuffer(input.bytes.byteLength);
    new Uint8Array(body).set(input.bytes);
    let response: Response;
    try {
      response = await fetchWithServiceBinding(this.env.CONTENT_AUTOMATION_SERVICE, url, {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          "x-dinqor-service-token": token,
          "x-dinqor-user-id": String(input.userId),
          "x-dinqor-content-type": input.contentType,
          "x-dinqor-original-name": encodeURIComponent(input.fileName),
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(45_000),
      }, this.fetcher);
    } catch { throw new PlatformMcpPortError(503, "Content media upload service is temporarily unavailable"); }
    const payload = await readJsonWithinLimit(response);
    if (!response.ok) {
      const message = isObject(payload) && typeof payload.message === "string" && payload.message.length <= 300
        ? payload.message : "Content service rejected the media upload";
      throw new PlatformMcpPortError(response.status, message);
    }
    if (!isObject(payload) || typeof payload.id !== "number" || !Number.isSafeInteger(payload.id) || payload.id < 1
      || typeof payload.url !== "string" || !payload.url) {
      throw new PlatformMcpPortError(502, "Content service returned an invalid media upload result");
    }
    return {
      assetId: payload.id,
      url: typeof payload.publicUrl === "string" && payload.publicUrl ? payload.publicUrl : payload.url,
      contentType: typeof payload.contentType === "string" && payload.contentType ? payload.contentType : input.contentType,
      width: typeof payload.width === "number" ? payload.width : null,
      height: typeof payload.height === "number" ? payload.height : null,
      fileName: typeof payload.originalName === "string" && payload.originalName ? payload.originalName : input.fileName,
    };
  }

  async managedPicture(input: Record<string, unknown>) {
    const data = await this.post("/internal/platform-integration/mcp/blog", { ...input, operation: "wechat-picture-v1" }, 130_000);
    if (!isObject(data) || typeof data.localPostId !== "number" || !Number.isSafeInteger(data.localPostId)) {
      throw new PlatformMcpPortError(502, "Invalid local picture receipt");
    }
    if (typeof data.externalId !== "string" || !data.externalId || !["published", "draft"].includes(String(data.delivery))) {
      throw new PlatformMcpPortError(502, "Invalid picture delivery");
    }
    return { localPostId: data.localPostId, externalId: data.externalId, delivery: data.delivery as "draft" | "published",
      url: typeof data.url === "string" ? data.url : null };
  }

  private blog(body: Record<string, unknown>): Promise<unknown> {
    return this.post("/internal/platform-integration/mcp/blog", body, 15_000);
  }

  async sendNotification(userId: number, body: Record<string, unknown>): Promise<string> {
    const payload = await this.post("/internal/content-automation/mail/send", body, 30_000, userId);
    if (!isObject(payload) || payload.code !== 200 || !isObject(payload.data)
      || payload.data.clientRequestId !== body.clientRequestId || typeof payload.data.status !== "string"
      || !["PENDING", "SENDING", "SENT", "FAILED"].includes(payload.data.status)) {
      throw new PlatformMcpPortError(502, "Invalid email delivery response");
    }
    return payload.data.status;
  }

  private async post(path: string, body: Record<string, unknown>, timeoutMs: number, userId?: number): Promise<unknown> {
    const base = this.env.CONTENT_AUTOMATION_SERVICE_URL?.trim() || (this.env.CONTENT_AUTOMATION_SERVICE ? "https://content-automation.internal" : undefined);
    const token = this.env.CONTENT_AUTOMATION_SERVICE_TOKEN;
    if (!base || !token) throw new PlatformMcpPortError(503, "Content service is not configured");
    let url: URL;
    try { url = new URL(path, base); } catch { throw new PlatformMcpPortError(503, "Content service URL is invalid"); }
    if (url.username || url.password || url.search || url.hash
      || (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))) {
      throw new PlatformMcpPortError(503, "Content service must use HTTPS");
    }
    let response: Response;
    try {
      response = await fetchWithServiceBinding(this.env.CONTENT_AUTOMATION_SERVICE, url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-dinqor-service-token": token,
          ...(userId ? { "x-user-id": String(userId) } : {}) },
        body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(timeoutMs),
      }, this.fetcher);
    } catch { throw new PlatformMcpPortError(503, "Content service is temporarily unavailable"); }
    const payload = await readJsonWithinLimit(response);
    if (!response.ok) {
      const message = isObject(payload) && typeof payload.message === "string" && payload.message.length <= 300
        ? payload.message : "Content service rejected the MCP operation";
      if (body.operation === "wechat-picture-v1" && isObject(payload) && isObject(payload.data)
        && typeof payload.data.localPostId === "number" && Number.isSafeInteger(payload.data.localPostId)) {
        throw new PictureSyncError(payload.data.localPostId, response.status, message, payload.data.outcomeUnknown === true);
      }
      throw new PlatformMcpPortError(response.status, message);
    }
    return payload;
  }
}

export class CoreMcpBillingMapper {
  constructor(private readonly env: PlatformEnvironment, private readonly fetcher: typeof fetch = fetch) {}

  async recipient(userId: number, event: "completed" | "failed") {
    const data = await this.post("/internal/v1/mcp/notification-email", { userId, event });
    if (!isObject(data) || typeof data.enabled !== "boolean" || (data.email !== null && typeof data.email !== "string")) {
      throw new PlatformMcpPortError(502, "Invalid account email response");
    }
    return { enabled: data.enabled, email: data.email };
  }

  async flatPoints(bizType: "csdn-publish" | "juejin-publish"): Promise<number> {
    const payload = await this.post("/internal/agent/billing/flat-points", { bizType });
    if (!isObject(payload) || !Number.isSafeInteger(payload.points) || (payload.points as number) < 0) {
      throw new PlatformMcpPortError(502, "Core returned an invalid billing price");
    }
    return payload.points as number;
  }

  async charge(input: { userId: number; bizType: string; bizKey: string; bizRef: string; points: number; remark: string }): Promise<void> {
    if (input.points <= 0) return;
    await this.post("/internal/agent/billing/charge-flat", input);
  }

  private async post(path: string, body: Record<string, unknown>): Promise<unknown> {
    const base = this.env.CORE_SERVICE_URL?.trim();
    const token = this.env.CORE_SERVICE_TOKEN;
    if (!base || !token) throw new PlatformMcpPortError(503, "Core billing service is not configured");
    let url: URL;
    try { url = new URL(path, base); } catch { throw new PlatformMcpPortError(503, "Core service URL is invalid"); }
    if (url.username || url.password || url.search || url.hash
      || (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))) {
      throw new PlatformMcpPortError(503, "Core service must use HTTPS");
    }
    let response: Response;
    try {
      response = await fetchWithServiceBinding(this.env.CORE_SERVICE, url, {
        method: "POST", headers: { "content-type": "application/json", "x-dinqor-service-token": token },
        body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(10_000),
      }, this.fetcher);
    } catch { throw new PlatformMcpPortError(503, "Core billing service is temporarily unavailable"); }
    const payload = await readJsonWithinLimit(response);
    if (!response.ok || !isObject(payload) || payload.code !== 200) {
      throw new PlatformMcpPortError(response.status || 502, "Core billing operation failed");
    }
    return payload.data;
  }
}

export class AgentMcpMapper implements PlatformMcpWorkspacePort {
  constructor(private readonly env: PlatformEnvironment, private readonly fetcher: typeof fetch = fetch) {}

  listConversations(input: { userId: number; page: number; size: number; search: string; projectId?: number }): Promise<unknown> {
    return this.call({ operation: "list_conversations", ...input });
  }
  getConversation(input: { userId: number; conversationId: number; limit?: number; offset?: number; includeTraces?: boolean }): Promise<unknown> {
    return this.call({ operation: "get_conversation", ...input });
  }
  listProjects(input: { userId: number; page: number }): Promise<unknown> {
    return this.call({ operation: "list_projects", ...input });
  }
  createProject(input: { userId: number; name: string }): Promise<unknown> {
    return this.call({ operation: "create_project", ...input });
  }
  bindConversationProject(input: { userId: number; conversationId: number; projectId: number | null }): Promise<unknown> {
    return this.call({ operation: "bind_conversation_project", ...input });
  }
  getProjectKnowledge(input: { userId: number; projectId: number }): Promise<unknown> {
    return this.call({ operation: "get_project_knowledge", ...input });
  }
  readProjectDocument(input: { userId: number; projectId: number; path: string; version?: number }): Promise<unknown> {
    return this.call({ operation: "read_project_document", ...input });
  }
  saveProjectDocument(input: {
    userId: number;
    projectId: number;
    path: string;
    expectedVersion: number;
    content: string;
    state?: "proposal" | "confirmed";
    conversationId?: number;
    requestId: string;
  }): Promise<unknown> {
    return this.call({ operation: "save_project_document", ...input });
  }
  reviewProjectDocument(input: {
    userId: number;
    projectId: number;
    path: string;
    expectedVersion: number;
    state: "proposal" | "confirmed" | "locked";
    requestId: string;
  }): Promise<unknown> {
    return this.call({ operation: "review_project_document", ...input });
  }
  searchProjectHistory(input: { userId: number; projectId: number; query: string; conversationId?: number; limit?: number }): Promise<unknown> {
    return this.call({ operation: "search_project_history", ...input });
  }
  getMediaAsset(input: { userId: number; assetId?: number; assetIds?: number[]; includeImage?: boolean }): Promise<unknown> {
    return this.call({ operation: "get_media_asset", ...input });
  }

  private async call(body: Record<string, unknown>): Promise<unknown> {
    const base = this.env.AGENT_SERVICE_URL?.trim();
    const token = await resolveOutgoingServiceToken(this.env.AGENT_SERVICE_TOKEN, this.env.CLUSTER_INTERNAL_SECRET, "agent")
      ?? this.env.INTERNAL_SERVICE_TOKEN;
    if (!base || !token) throw new PlatformMcpPortError(503, "Agent workspace service is not configured");
    let url: URL;
    try { url = new URL("/internal/platform-integration/mcp/agent", base); }
    catch { throw new PlatformMcpPortError(503, "Agent workspace service URL is invalid"); }
    if (url.username || url.password || url.search || url.hash
      || (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))) {
      throw new PlatformMcpPortError(503, "Agent workspace service must use HTTPS");
    }
    let response: Response;
    try {
      response = await fetchWithServiceBinding(this.env.AGENT_SERVICE, url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-dinqor-service-token": token },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      }, this.fetcher);
    } catch {
      throw new PlatformMcpPortError(503, "Agent workspace service is temporarily unavailable");
    }
    const payload = await readJsonWithinLimit(response);
    if (!response.ok) {
      const message = isObject(payload) && typeof payload.message === "string" && payload.message.length <= 300
        ? payload.message
        : "Agent workspace service rejected the MCP operation";
      throw new PlatformMcpPortError(response.status, message);
    }
    return payload;
  }
}

async function readJsonWithinLimit(response: Response): Promise<unknown> {
  const declared = response.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > MAX_RESPONSE_BYTES)) {
    throw new PlatformMcpPortError(502, "Service response exceeded the allowed size");
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new PlatformMcpPortError(502, "Service response exceeded the allowed size");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown; }
  catch { throw new PlatformMcpPortError(502, "Service returned invalid JSON"); }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
