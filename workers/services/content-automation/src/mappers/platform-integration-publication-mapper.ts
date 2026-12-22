import type {
  PlatformConnectionsSnapshot,
  PlatformPublicationPort,
  BlogSyncResult,
  PublishingReadinessSnapshot,
} from "../interfaces/external-publication.js";
import { fetchWithServiceBinding, type WorkerServiceBinding } from "@dinqor/worker-runtime";
import type {
  PlatformArticlePort,
  PlatformArticleRecord,
  PlatformArticleSource,
} from "../interfaces/platform-article.js";

export interface PlatformPublicationEnvironment {
  PLATFORM_INTEGRATION_SERVICE_URL?: string;
  PLATFORM_INTEGRATION_SERVICE_TOKEN?: string;
  PLATFORM_INTEGRATION_SERVICE?: WorkerServiceBinding;
}

export class PlatformPublicationError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly outcomeUnknown: boolean = status >= 500 || status === 409,
    /** Machine-readable reason from the publication service, when it supplies one. */
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = "PlatformPublicationError";
  }
}

const MAX_PLATFORM_RESPONSE_BYTES = 16 * 1024;

async function readJsonWithinLimit(response: Response): Promise<unknown> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength && Number(declaredLength) > MAX_PLATFORM_RESPONSE_BYTES) {
    throw new Error("Platform response too large");
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_PLATFORM_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("Platform response too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
}

export class PlatformIntegrationPublicationMapper implements PlatformPublicationPort, PlatformArticlePort {
  constructor(private readonly env: PlatformPublicationEnvironment) {}

  async listArticles(input: {
    userId: number;
    platform: PlatformArticleSource;
    kind: "published" | "draft";
    cursor: string;
    size: number;
  }): Promise<{ records: Omit<PlatformArticleRecord, "postId">[]; cursor: string | null; hasMore: boolean }> {
    const baseUrl = this.env.PLATFORM_INTEGRATION_SERVICE_URL?.trim();
    const token = this.env.PLATFORM_INTEGRATION_SERVICE_TOKEN;
    if (!baseUrl || !token) throw new PlatformPublicationError(503, "站外同步服务尚未配置内网凭证");

    let endpoint: URL;
    try {
      endpoint = new URL(`/internal/platform-integration/articles/${input.platform}`, baseUrl);
    } catch {
      throw new PlatformPublicationError(503, "站外同步服务配置无效");
    }
    endpoint.searchParams.set("userId", String(input.userId));
    endpoint.searchParams.set("size", String(input.size));
    if (input.cursor) endpoint.searchParams.set("cursor", input.cursor);
    if (input.platform !== "csdn") endpoint.searchParams.set("kind", input.kind);
    if (endpoint.username || endpoint.password || endpoint.hash
      || (endpoint.protocol !== "https:"
        && !(endpoint.protocol === "http:" && (endpoint.hostname === "127.0.0.1" || endpoint.hostname === "localhost")))) {
      throw new PlatformPublicationError(503, "站外同步服务必须使用 HTTPS");
    }

    let response: Response;
    try {
      response = await fetchWithServiceBinding(this.env.PLATFORM_INTEGRATION_SERVICE, endpoint, {
        method: "GET",
        headers: { "x-dinqor-service-token": token },
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new PlatformPublicationError(503, "站外同步服务暂时无法连接");
    }
    if (!response.ok) throw await this.failure(response);

    let payload: unknown;
    try {
      payload = await readJsonWithinLimit(response);
    } catch {
      throw new PlatformPublicationError(502, "站外文章列表返回了无效结果");
    }
    const root = payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload as Record<string, unknown> : null;
    if (!root || !Array.isArray(root.records)) {
      throw new PlatformPublicationError(502, "站外文章列表返回了无效结果");
    }

    const records: Omit<PlatformArticleRecord, "postId">[] = [];
    for (const item of root.records) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const row = item as Record<string, unknown>;
      if (typeof row.externalId !== "string" || !row.externalId || row.externalId.length > 200) continue;
      records.push({
        externalId: row.externalId,
        title: typeof row.title === "string" && row.title.trim() ? row.title.slice(0, 300) : "（无标题）",
        url: typeof row.url === "string" && row.url ? row.url : null,
        kind: row.kind === "draft" ? "draft" : "published",
        ...(input.platform === "wechat_mp" && (row.articleType === "news" || row.articleType === "newspic" || row.articleType === "mixed")
          ? { articleType: row.articleType,
            ...(row.articleType !== "news" && typeof row.imageCount === "number" && Number.isSafeInteger(row.imageCount) && row.imageCount > 0
              ? { imageCount: row.imageCount } : {}) } : {}),
        status: typeof row.status === "string" ? row.status : null,
        publishedAt: typeof row.publishedAt === "string" ? row.publishedAt : null,
      });
    }
    return {
      records,
      cursor: typeof root.cursor === "string" && root.cursor ? root.cursor : null,
      hasMore: root.hasMore === true,
    };
  }

  async removeArticle(input: {
    userId: number;
    platform: PlatformArticleSource;
    externalId: string;
    kind: "published" | "draft";
  }): Promise<{ platform: PlatformArticleSource; externalId: string }> {
    const baseUrl = this.env.PLATFORM_INTEGRATION_SERVICE_URL?.trim();
    const token = this.env.PLATFORM_INTEGRATION_SERVICE_TOKEN;
    if (!baseUrl || !token) throw new PlatformPublicationError(503, "站外同步服务尚未配置内网凭证");

    let endpoint: URL;
    try {
      endpoint = new URL(`/internal/platform-integration/articles/${input.platform}`, baseUrl);
    } catch {
      throw new PlatformPublicationError(503, "站外同步服务配置无效");
    }
    endpoint.searchParams.set("userId", String(input.userId));
    endpoint.searchParams.set("externalId", input.externalId);
    if (input.platform !== "csdn") endpoint.searchParams.set("kind", input.kind);
    if (endpoint.username || endpoint.password || endpoint.hash
      || (endpoint.protocol !== "https:"
        && !(endpoint.protocol === "http:" && (endpoint.hostname === "127.0.0.1" || endpoint.hostname === "localhost")))) {
      throw new PlatformPublicationError(503, "站外同步服务必须使用 HTTPS");
    }

    let response: Response;
    try {
      response = await fetchWithServiceBinding(this.env.PLATFORM_INTEGRATION_SERVICE, endpoint, {
        method: "DELETE",
        headers: { "x-dinqor-service-token": token },
        redirect: "manual",
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new PlatformPublicationError(503, "站外同步服务暂时无法连接");
    }
    if (!response.ok) throw await this.failure(response);

    let payload: unknown;
    try {
      payload = await readJsonWithinLimit(response);
    } catch {
      throw new PlatformPublicationError(502, "站外文章删除返回了无效结果");
    }
    const root = payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload as Record<string, unknown> : null;
    // 平台已经删掉时仍返回成功，调用方据此刷新列表即可。
    if (!root || root.platform !== input.platform || typeof root.externalId !== "string") {
      throw new PlatformPublicationError(502, "站外文章删除返回了无效结果");
    }
    return { platform: input.platform, externalId: root.externalId };
  }

  async publish(input: {
    picture?: import("../interfaces/external-publication.js").NativePicture;
    userId: number;
    postId: number;
    platform: "csdn" | "juejin" | "wechat_mp";
    juejinCategoryId?: string | null;
    juejinTagIds?: string[] | null;
    existingExternalId?: string | null;
    delivery?: "draft" | "published";
    post: {
      id: number;
      title: string;
      summary: string;
      content: string;
      category: string;
      categoryName: string | null;
      coverImage: string | null;
      tags: string[];
    };
  }): Promise<BlogSyncResult> {
    const baseUrl = this.env.PLATFORM_INTEGRATION_SERVICE_URL?.trim();
    const token = this.env.PLATFORM_INTEGRATION_SERVICE_TOKEN;
    if (!baseUrl || !token) throw new PlatformPublicationError(503, "站外同步服务尚未配置内网凭证");

    let endpoint: URL;
    try {
      endpoint = new URL(
        input.picture ? "/internal/platform-integration/v1/wechat-pictures/deliver"
          : `/internal/platform-integration/blog-posts/${input.postId}/sync/${input.platform}`,
        baseUrl,
      );
    } catch {
      throw new PlatformPublicationError(503, "站外同步服务配置无效");
    }
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash
      || (endpoint.protocol !== "https:"
        && !(endpoint.protocol === "http:" && (endpoint.hostname === "127.0.0.1" || endpoint.hostname === "localhost")))) {
      throw new PlatformPublicationError(503, "站外同步服务必须使用 HTTPS");
    }

    let response: Response;
    try {
      response = await fetchWithServiceBinding(this.env.PLATFORM_INTEGRATION_SERVICE, endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "x-dinqor-service-token": token },
        body: JSON.stringify({
          userId: input.userId,
          postId: input.postId,
          post: input.post,
          ...(input.picture ? { picture: input.picture } : {}),
          ...(input.platform === "juejin" ? {
            juejinCategoryId: input.juejinCategoryId,
            juejinTagIds: input.juejinTagIds,
          } : {}),
          ...(input.existingExternalId ? { existingExternalId: input.existingExternalId } : {}),
          ...(input.delivery ? { delivery: input.delivery } : {}),
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(90_000),
      });
    } catch {
      throw new PlatformPublicationError(503, "站外同步服务暂时无法连接");
    }
    if (!response.ok) throw await this.failure(response);

    try {
      const value = await readJsonWithinLimit(response);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid result");
      const data = value as Record<string, unknown>;
      if ((input.picture && (data.articleType !== "newspic" || data.delivery !== "draft"))
        || data.platform !== input.platform || typeof data.externalId !== "string" || !data.externalId
        || (data.url !== null && data.url !== undefined && typeof data.url !== "string")) {
        throw new Error("invalid result");
      }
      return {
        platform: input.platform,
        externalId: data.externalId,
        url: typeof data.url === "string" ? data.url : null,
        ...(data.delivery === "draft" || data.delivery === "published" ? { delivery: data.delivery } : {}),
        ...(data.coverSource === "post_cover" || data.coverSource === "inline_image" || data.coverSource === "fallback"
          ? { coverSource: data.coverSource } : {}),
        ...(data.draftAction === "updated" || data.draftAction === "created" ? { draftAction: data.draftAction } : {}),
        ...(typeof data.inlineImageCount === "number" && Number.isSafeInteger(data.inlineImageCount) && data.inlineImageCount >= 0
          ? { inlineImageCount: data.inlineImageCount } : {}),
        ...(typeof data.inlineImageUploadedCount === "number" && Number.isSafeInteger(data.inlineImageUploadedCount) && data.inlineImageUploadedCount >= 0
          ? { inlineImageUploadedCount: data.inlineImageUploadedCount } : {}),
      };
    } catch {
      throw new PlatformPublicationError(502, "站外同步服务返回了无效结果");
    }
  }

  async remove(input: {
    userId: number;
    postId: number;
    platform: "csdn" | "juejin" | "wechat_mp";
    externalId: string;
    delivery?: "draft" | "published";
  }): Promise<void> {
    if (input.platform === "wechat_mp") {
      // WeChat records either a draft media_id or a freepublish id; the two need different endpoints.
      throw new PlatformPublicationError(409,
        "公众号文章请到公众号后台删除，站内暂不支持", false, "PLATFORM_REMOVE_UNSUPPORTED");
    }
    const baseUrl = this.env.PLATFORM_INTEGRATION_SERVICE_URL?.trim();
    const token = this.env.PLATFORM_INTEGRATION_SERVICE_TOKEN;
    if (!baseUrl || !token) throw new PlatformPublicationError(503, "站外同步服务尚未配置内网凭证");

    let endpoint: URL;
    try {
      endpoint = new URL(
        `/internal/platform-integration/blog-posts/${input.postId}/sync/${input.platform}`,
        baseUrl,
      );
    } catch {
      throw new PlatformPublicationError(503, "站外同步服务配置无效");
    }
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash
      || (endpoint.protocol !== "https:"
        && !(endpoint.protocol === "http:" && (endpoint.hostname === "127.0.0.1" || endpoint.hostname === "localhost")))) {
      throw new PlatformPublicationError(503, "站外同步服务必须使用 HTTPS");
    }

    let response: Response;
    try {
      response = await fetchWithServiceBinding(this.env.PLATFORM_INTEGRATION_SERVICE, endpoint, {
        method: "DELETE",
        headers: { "content-type": "application/json", "x-dinqor-service-token": token },
        body: JSON.stringify({
          userId: input.userId,
          postId: input.postId,
          externalId: input.externalId,
          ...(input.delivery ? { delivery: input.delivery } : {}),
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new PlatformPublicationError(503, "站外同步服务暂时无法连接");
    }
    if (!response.ok) throw await this.failure(response);
    // Drain the receipt so the binding is released even though only the status matters here.
    try { await response.body?.cancel(); } catch { /* the deletion already succeeded */ }
  }

  /** Maps a provider error body onto the ledger's status, message, and reason code. */
  private async failure(response: Response): Promise<PlatformPublicationError> {
    let message = "站外同步服务暂时不可用";
    let explicitOutcomeUnknown: boolean | undefined;
    let providerCode: string | null = null;
    try {
      const payload = await readJsonWithinLimit(response);
      if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        const record = payload as Record<string, unknown>;
        const candidate = record.message;
        if (typeof candidate === "string" && candidate.length <= 200) message = candidate;
        if (record.data && typeof record.data === "object" && !Array.isArray(record.data)) {
          const data = record.data as Record<string, unknown>;
          const rawUnknown = data.outcomeUnknown;
          if (typeof rawUnknown === "boolean") explicitOutcomeUnknown = rawUnknown;
          // A quota rejection must stay distinguishable from a genuine outage downstream.
          if (typeof data.code === "string" && /^[A-Z0-9_]{1,64}$/.test(data.code)) providerCode = data.code;
        }
      }
    } catch {
      // Keep the external service response generic when it is not a valid JSON error.
    }
    const status = response.status >= 400 && response.status <= 599 ? response.status : 502;
    return new PlatformPublicationError(
      status,
      message,
      explicitOutcomeUnknown ?? (status >= 500 || status === 409),
      providerCode,
    );
  }

  async getPlatformConnections(userId: number): Promise<PlatformConnectionsSnapshot> {
    const baseUrl = this.env.PLATFORM_INTEGRATION_SERVICE_URL?.trim();
    const token = this.env.PLATFORM_INTEGRATION_SERVICE_TOKEN;
    if (!baseUrl || !token) throw new PlatformPublicationError(503, "发布平台状态服务尚未配置");

    const fetchJson = async (path: string): Promise<Record<string, unknown> | null> => {
      let endpoint: URL;
      try {
        endpoint = new URL(path, baseUrl);
      } catch {
        throw new PlatformPublicationError(503, "站外同步服务地址配置无效");
      }
      if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash
        || (endpoint.protocol !== "https:"
          && !(endpoint.protocol === "http:" && ["127.0.0.1", "localhost"].includes(endpoint.hostname)))) {
        throw new PlatformPublicationError(503, "站外同步服务地址必须使用 HTTPS");
      }
      let response: Response;
      try {
        response = await fetchWithServiceBinding(this.env.PLATFORM_INTEGRATION_SERVICE, endpoint, {
          method: "GET",
          headers: {
            "x-dinqor-service-token": token,
            "x-user-id": String(userId),
          },
          redirect: "manual",
          signal: AbortSignal.timeout(8_000),
        });
      } catch {
        throw new PlatformPublicationError(503, "发布平台状态服务暂时无法连接");
      }
      if (!response.ok) return null;
      const value = await readJsonWithinLimit(response);
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      const root = value as Record<string, unknown>;
      const data = root.data;
      return data && typeof data === "object" && !Array.isArray(data)
        ? data as Record<string, unknown>
        : null;
    };

    const [connectionsData, wechatConfig] = await Promise.all([
      fetchJson("/api/platform-connections"),
      fetchJson("/api/publishing/wechat_mp/config").catch(() => null),
    ]);
    const connections = connectionsData?.connections && typeof connectionsData.connections === "object"
      ? connectionsData.connections as Record<string, unknown>
      : {};
    const profiles = connectionsData?.profiles && typeof connectionsData.profiles === "object"
      ? connectionsData.profiles as Record<string, unknown>
      : {};
    const profileNickname = (key: string): string | null => {
      const profile = profiles[key];
      if (!profile || typeof profile !== "object" || Array.isArray(profile)) return null;
      const nickname = (profile as Record<string, unknown>).nickname;
      return typeof nickname === "string" && nickname.trim() ? nickname.trim() : null;
    };
    const statusOf = (key: string): string =>
      typeof connections[key] === "string" ? String(connections[key]) : "NOT_AUTHORIZED";
    const publishingRaw = connectionsData?.publishing && typeof connectionsData.publishing === "object"
      ? connectionsData.publishing as Record<string, unknown>
      : {};
    // 缺字段时按未就绪处理，避免把"拿不到状态"误报成"可以发布"。
    const publishingOf = (key: string): PublishingReadinessSnapshot => {
      const entry = publishingRaw[key];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return { enabled: true, ready: false, missingKeys: [] };
      }
      const value = entry as Record<string, unknown>;
      const missingKeys = Array.isArray(value.missingKeys)
        ? value.missingKeys.filter((item): item is string => typeof item === "string")
        : [];
      return {
        enabled: value.enabled !== false,
        ready: value.ready === true,
        missingKeys,
      };
    };

    return {
      publishing: {
        csdn: publishingOf("csdn"),
        juejin: publishingOf("juejin"),
        wechat_mp: publishingOf("wechat_mp"),
      },
      csdn: {
        status: statusOf("csdn"),
        nickname: profileNickname("csdn"),
      },
      juejin: {
        status: statusOf("juejin"),
        nickname: profileNickname("juejin"),
      },
      wechat_mp: {
        status: typeof wechatConfig?.status === "string" ? wechatConfig.status : statusOf("wechat_mp"),
        configured: wechatConfig?.configured === true,
        accountNickname: typeof wechatConfig?.accountNickname === "string" && wechatConfig.accountNickname.trim()
          ? wechatConfig.accountNickname.trim()
          : profileNickname("wechat_mp"),
        accountType: wechatConfig?.accountType === "verified" ? "verified" : "personal",
        publishAction: wechatConfig?.publishAction === "freepublish" ? "freepublish" : "draft",
        integrationMode: wechatConfig?.integrationMode === "publish_and_reply" ? "publish_and_reply" : "publish_only",
        aiReplyEnabled: wechatConfig?.aiReplyEnabled === true,
      },
    };
  }
}
