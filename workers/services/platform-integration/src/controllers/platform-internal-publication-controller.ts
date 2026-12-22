import { PictureSyncError, PlatformMcpPortError, type PlatformMcpWechatPicturePort } from "../interfaces/platform-mcp-ports.js";
import { pictureFingerprint } from "../services/managed-picture-service.js";
import { PictureDraftLedger } from "../mappers/d1-picture-draft-mapper.js";
import { apiError, jsonResponse, verifyServiceRequestToken } from "@dinqor/worker-runtime";
import type { PlatformEnvironment } from "../interfaces/platform-environment.js";
import type { CsdnPublicationService } from "../services/csdn-publication-service.js";
import type { JuejinPublicationService } from "../services/juejin-publication-service.js";
import type { WechatMpService } from "../services/wechat-mp-service.js";
import { PlatformCredentialError } from "../services/platform-credential-service.js";
import { isPublicationDelivery } from "../interfaces/publication-delivery.js";
import { publicationReadinessResponse } from "../services/platform-publishing-readiness.js";

const PUBLICATION_PATH = /^\/internal\/platform-integration\/blog-posts\/([1-9]\d{0,17})\/sync\/(csdn|juejin|wechat_mp)$/;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

type InternalPlatform = "csdn" | "juejin" | "wechat_mp";

/**
 * Executes a publication that the Content ledger has already owner-checked and claimed.
 *
 * <p>The public sync endpoint hands the request to Content so the attempt lease, deduplication and
 * result ledger stay in one owner; Content then calls back here over the service binding. This
 * controller is that callback and therefore trusts the caller's claim, not the public session.</p>
 */
export async function handleInternalPublicationRequest(
  request: Request,
  env: PlatformEnvironment,
  services: { csdn: CsdnPublicationService; juejin: JuejinPublicationService; wechat: WechatMpService; pictures?: PlatformMcpWechatPicturePort },
): Promise<Response | null> {
  const match = new URL(request.url).pathname.match(PUBLICATION_PATH);
  const picture = new URL(request.url).pathname.match(/^\/internal\/platform-integration\/v1\/wechat-pictures\/(target|draft|managed|deliver)$/);
  if (!match && !picture) return null;
  if (request.method !== "POST") return apiError(405, "Method not allowed");
  if (!(await verifyServiceRequestToken(request.headers.get("x-dinqor-service-token"), "platform-integration", env))) {
    return apiError(401, "Service authentication required");
  }

  if (picture) {
    const blocked = publicationReadinessResponse(env, "wechat_mp");
    if (blocked) return blocked;
    const body = await readBody(request);
    if (body instanceof Response) return body;
    const {userId, previewId, appId, title, caption, assetIds} = body;
    if (typeof userId !== "number" || !Number.isSafeInteger(userId) || userId < 1) return apiError(400, "用户无效");
    try {
      if (picture[1] === "target") return jsonResponse(await services.wechat.pictureTarget(userId));
      if (picture[1] === "deliver") {
        const details = (body.picture ?? {}) as Record<string, unknown>;
        const post = (body.post ?? {}) as Record<string, unknown>;
        const { caption, assetIds } = details;
        const appId = details.appId ?? (await services.wechat.pictureTarget(userId)).appId;
        const title = post.title;
        if (typeof appId !== "string" || !appId || typeof caption !== "string" || !caption.trim()
          || caption.length > 1000 || typeof title !== "string" || !title.trim() || title.length > 32
          || !Number.isSafeInteger(body.postId) || body.postId !== post.id || !Array.isArray(assetIds)
          || !assetIds.length || assetIds.length > 20 || new Set(assetIds).size !== assetIds.length
          || !assetIds.every(id => Number.isSafeInteger(id) && id > 0) || body.delivery === "published") {
          return apiError(400, "微信贴图仅支持原生草稿，请核对素材与文案");
        }
        const previous = optionalText(body.existingExternalId);
        const previewId = await pictureFingerprint(userId, appId, title, caption, assetIds, previous);
        const externalId = await services.wechat.syncPicture({
          userId, appId, title, caption, assetIds, previewId,
        }, new PictureDraftLedger(env.DB));
        return jsonResponse({ platform: "wechat_mp", externalId, url: null, delivery: "draft", articleType: "newspic", draftAction: "created" });
      }
      if (typeof previewId !== "string" || !/^[a-f0-9-]{36}$/.test(previewId) || typeof appId !== "string" || !appId
        || typeof title !== "string" || !title.trim() || title.length > 32 || typeof caption !== "string" || !caption.trim() || caption.length > 1000
        || !Array.isArray(assetIds) || !assetIds.length || assetIds.length > 20 || new Set(assetIds).size !== assetIds.length
        || !assetIds.every(id => Number.isSafeInteger(id) && id > 0)) return apiError(400, "贴图预览参数无效");
      if (picture[1] === "managed" || services.pictures) {
        if (!services.pictures) return apiError(503, "贴图管理服务不可用");
        if (typeof body.categoryId !== "string" || !body.categoryId.trim()) return apiError(400, "请选择贴图分类");
        return jsonResponse(await services.pictures.syncPictureDraft({userId, previewId, appId, title, caption, assetIds,
          categoryId: body.categoryId, tags: body.tags as string[] | undefined}));
      }
      const externalId = await services.wechat.syncPicture({userId, previewId, appId, title, caption, assetIds}, new PictureDraftLedger(env.DB));
      return jsonResponse({ externalId, delivery: "draft", articleType: "newspic" });
    } catch (error) {
      if (error instanceof PictureSyncError) return apiError(error.status, `本地文章 #${error.localPostId} 已保存，${error.message}`,
        {localPostId: error.localPostId, outcomeUnknown: error.outcomeUnknown});
      if (error instanceof PlatformMcpPortError) return apiError(error.status, error.message);
      if (error instanceof PlatformCredentialError) return apiError(error.status, error.message, {outcomeUnknown:error.outcomeUnknown});
      return apiError(503, "无法确认微信贴图草稿结果", {outcomeUnknown:true});
    }
  }
  if (!match) return null;
  const postId = Number(match[1]);
  const platform = match[2] as InternalPlatform;
  const blocked = publicationReadinessResponse(env, platform);
  if (blocked) return blocked;
  if (!Number.isSafeInteger(postId) || postId < 1) return apiError(400, "文章 ID 无效");

  const body = await readBody(request);
  if (body instanceof Response) return body;
  const article = articleOf(body.post);
  if (!article) return apiError(400, "站外同步文章载荷非法");
  const userId = body.userId;
  if (!Number.isSafeInteger(userId) || (userId as number) < 1) return apiError(400, "站外同步请求参数非法");
  if (body.delivery !== undefined && body.delivery !== null && !isPublicationDelivery(body.delivery)) {
    return apiError(400, "站外同步请求参数非法");
  }
  const delivery = isPublicationDelivery(body.delivery) ? body.delivery : undefined;

  try {
    const owner = userId as number;
    if (platform === "csdn") {
      const result = await services.csdn.publish({
        userId: owner, postId,
        title: article.title, summary: article.summary, content: article.content,
        category: article.category, coverImage: article.coverImage, tags: article.tags,
        ...(delivery ? { delivery } : {}),
      });
      return jsonResponse({
        platform: "csdn", externalId: result.externalId, url: result.url, delivery: result.delivery,
      });
    }
    if (platform === "juejin") {
      const result = await services.juejin.publish({
        userId: owner, postId,
        categoryId: optionalText(body.juejinCategoryId),
        tagIds: optionalTextArray(body.juejinTagIds),
        ...(delivery ? { delivery } : {}),
        post: {
          id: postId, title: article.title, summary: article.summary, content: article.content,
          category: article.category, categoryName: article.categoryName,
          coverImage: article.coverImage, tags: article.tags,
        },
      });
      return jsonResponse({
        platform: "juejin", externalId: result.externalId, url: result.url, delivery: result.delivery,
      });
    }
    const result = await services.wechat.publish({
      userId: owner, postId,
      title: article.title, summary: article.summary, content: article.content,
      category: article.category, coverImage: article.coverImage, tags: article.tags,
      existingDraftMediaId: optionalText(body.existingExternalId),
      ...(delivery ? { delivery } : {}),
    });
    return jsonResponse({
      platform: "wechat_mp", externalId: result.externalId, url: result.url,
      delivery: result.delivery,
      ...(result.coverSource ? { coverSource: result.coverSource } : {}),
      ...(result.draftAction ? { draftAction: result.draftAction } : {}),
      ...(typeof result.inlineImageCount === "number" ? { inlineImageCount: result.inlineImageCount } : {}),
      ...(typeof result.inlineImageUploadedCount === "number"
        ? { inlineImageUploadedCount: result.inlineImageUploadedCount } : {}),
    });
  } catch (error) {
    if (error instanceof PlatformCredentialError) {
      return apiError(error.status, error.message, {
        outcomeUnknown: error.outcomeUnknown === true,
        ...(error.code ? { code: error.code } : {}),
      });
    }
    return apiError(503, "站外发布暂时不可用", { outcomeUnknown: true });
  }
}

interface ArticlePayload {
  title: string;
  summary: string;
  content: string;
  category: string | null;
  categoryName: string | null;
  coverImage: string | null;
  tags: string[];
}

function articleOf(value: unknown): ArticlePayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const title = typeof record.title === "string" ? record.title.trim() : "";
  const content = typeof record.content === "string" ? record.content : "";
  if (!title || !content.trim()) return null;
  return {
    title,
    summary: typeof record.summary === "string" ? record.summary : "",
    content,
    category: optionalText(record.category),
    categoryName: optionalText(record.categoryName),
    coverImage: optionalText(record.coverImage),
    tags: optionalTextArray(record.tags) ?? [],
  };
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function optionalTextArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return items.length ? items : null;
}

async function readBody(request: Request): Promise<Record<string, unknown> | Response> {
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
    return apiError(413, "请求内容过大");
  }
  const reader = request.body?.getReader();
  if (!reader) return apiError(400, "请求内容为空");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) {
        await reader.cancel();
        return apiError(413, "请求内容过大");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return apiError(400, "请求内容格式不正确");
    return parsed as Record<string, unknown>;
  } catch {
    return apiError(400, "请求内容格式不正确");
  }
}
