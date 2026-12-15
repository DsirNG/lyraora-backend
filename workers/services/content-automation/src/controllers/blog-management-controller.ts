import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import { BlogManagementError, BlogManagementService } from "../services/blog-management-service.js";
import type { PlatformArticleService } from "../services/platform-article-service.js";
import { PlatformPublicationError } from "../mappers/platform-integration-publication-mapper.js";

const MAX_REQUEST_BYTES = 4 * 1024 * 1024;

function success(data: unknown): Response {
  return jsonResponse({ code: 200, message: "success", data });
}

function userIdFromGateway(request: Request): number | null {
  const raw = request.headers.get("x-user-id")?.trim();
  if (!raw || !/^[1-9]\d{0,17}$/.test(raw)) return null;
  const userId = Number(raw);
  return Number.isSafeInteger(userId) ? userId : null;
}

function parseIntegerParameter(params: URLSearchParams, name: string, defaultValue: number): number | null {
  const raw = params.get(name);
  if (raw === null) return defaultValue;
  if (!/^-?\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function parsePostId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

async function readJson(request: Request): Promise<unknown> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_REQUEST_BYTES)) {
    throw new BlogManagementError(413, "文章请求载荷过大");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new BlogManagementError(400, "请求体不能为空");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_REQUEST_BYTES) {
        await reader.cancel();
        throw new BlogManagementError(413, "文章请求载荷过大");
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
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new BlogManagementError(400, "文章请求格式不正确");
  }
}

function errorResponse(error: unknown): Response {
  if (error instanceof BlogManagementError) return apiError(error.status, error.message);
  // 平台侧的错误（授权失效、无权限、删除失败）必须原样透出，不能一律折成 503。
  if (error instanceof PlatformPublicationError) {
    return apiError(error.status, error.message, {
      outcomeUnknown: error.outcomeUnknown,
      ...(error.code ? { code: error.code } : {}),
    });
  }
  console.error("blog.management.unexpected_error", {
    errorName: error instanceof Error ? error.name : "UnknownError",
    message: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
  });
  return apiError(503, "文章管理暂时不可用");
}

export async function handleBlogManagementRequest(
  request: Request,
  service: BlogManagementService,
  platformArticles?: PlatformArticleService,
): Promise<Response | null> {
  const { pathname, searchParams } = new URL(request.url);
  const userId = userIdFromGateway(request);

  // 平台账号下的文章删除：平台上的文章可能从没经过本站，所以不按本站文章 id 删。
  const platformDeleteMatch = pathname.match(
    /^\/api\/blog\/posts\/mine\/(csdn|juejin|wechat_mp)\/articles$/,
  );
  if (request.method === "DELETE" && platformDeleteMatch) {
    if (userId === null) return apiError(401, "未登录或登录已过期");
    if (!platformArticles) return apiError(503, "站外文章删除暂不可用");
    try {
      return success(await platformArticles.remove(
        userId,
        platformDeleteMatch[1] as "csdn" | "juejin" | "wechat_mp",
        {
          externalId: searchParams.get("externalId") ?? "",
          kind: searchParams.get("kind") === "draft" ? "draft" : "published",
        },
      ));
    } catch (error) {
      return errorResponse(error);
    }
  }

  if (request.method === "GET" && (
    pathname === "/api/blog/posts/mine" || /^\/api\/blog\/posts\/mine\/\d+$/.test(pathname)
    || pathname === "/api/blog/posts/publish-status"
    || pathname === "/api/blog/posts/publish-rhythm"
    || pathname === "/api/blog/posts/manage-stats"
  )) {
    if (userId === null) return apiError(401, "未登录或登录已过期");
    try {
      if (pathname === "/api/blog/posts/mine") {
        // 同一个入口按平台取数：带 platform 时列出该平台账号下的文章，而不是本站文章。
        const platform = searchParams.get("platform");
        if (platform) {
          if (platform !== "csdn" && platform !== "juejin" && platform !== "wechat_mp") {
            return apiError(400, "不支持的平台");
          }
          if (!platformArticles) return apiError(503, "站外文章列表暂不可用");
          const size = parseIntegerParameter(searchParams, "size", 20);
          if (size === null) return apiError(400, "Invalid page, size, or status");
          // 公众号默认看草稿箱；掘金默认看已发布。
          const kind = searchParams.has("kind")
            ? (searchParams.get("kind") === "draft" ? "draft" : "published")
            : (platform === "wechat_mp" ? "draft" : "published");
          const cursor = searchParams.get("cursor") ?? "";
          return success(await platformArticles.list(userId, platform, kind, cursor, size));
        }
        const page = parseIntegerParameter(searchParams, "page", 1);
        const size = parseIntegerParameter(searchParams, "size", 10);
        const status = searchParams.has("status") ? parseIntegerParameter(searchParams, "status", 0) : null;
        if (page === null || size === null || status === null && searchParams.has("status")) {
          return apiError(400, "Invalid page, size, or status");
        }
        return success(await service.listMine(userId, status, searchParams.get("search") ?? "", page, size));
      }
      const mineMatch = pathname.match(/^\/api\/blog\/posts\/mine\/(\d+)$/);
      if (mineMatch) {
        const postId = parsePostId(mineMatch[1]);
        if (postId === null) return apiError(400, "Invalid article ID");
        if (searchParams.get("edit") === "v1") {
          const offset = parseIntegerParameter(searchParams, "offset", 0);
          const limit = parseIntegerParameter(searchParams, "limit", 2000);
          if (offset === null || limit === null) return apiError(400, "文章分段参数错误");
          return success(await service.readBodySegment(userId, postId, offset, limit, searchParams.get("locate")));
        }
        const post = await service.findMine(userId, postId);
        return post ? success(post) : apiError(404, "文章不存在");
      }
      if (pathname === "/api/blog/posts/publish-status") {
        const requestId = searchParams.get("requestId");
        if (!requestId?.trim()) return apiError(400, "requestId is required");
        const postId = await service.publishedPostId(userId, requestId);
        return success({ status: postId === null ? "pending" : "published", postId });
      }
      if (pathname === "/api/blog/posts/publish-rhythm") return success(await service.publishRhythm(userId));
      return success(await service.manageStats(userId));
    } catch (error) {
      return errorResponse(error);
    }
  }

  const statusMatch = pathname.match(/^\/api\/blog\/posts\/(\d+)\/status$/);
  const permanentMatch = pathname.match(/^\/api\/blog\/posts\/(\d+)\/permanent$/);
  const postMatch = pathname.match(/^\/api\/blog\/posts\/(\d+)$/);
  const matchesRoute = request.method === "PATCH" && statusMatch
    || request.method === "DELETE" && permanentMatch
    || (request.method === "PUT" || request.method === "DELETE") && postMatch;
  if (!matchesRoute) return null;
  if (userId === null) return apiError(401, "未登录或登录已过期");

  try {
    if (statusMatch && request.method === "PATCH") {
      const postId = parsePostId(statusMatch[1]);
      if (postId === null) return apiError(400, "Invalid article ID");
      return success(await service.updateStatus(userId, postId, await readJson(request)));
    }
    if (permanentMatch && request.method === "DELETE") {
      const postId = parsePostId(permanentMatch[1]);
      if (postId === null) return apiError(400, "Invalid article ID");
      await service.permanentlyDelete(userId, postId);
      return success(null);
    }
    if (postMatch) {
      const postId = parsePostId(postMatch[1]);
      if (postId === null) return apiError(400, "Invalid article ID");
      if (request.method === "DELETE") {
        await service.moveToTrash(userId, postId);
        return success(null);
      }
      return success(await service.update(userId, postId, await readJson(request)));
    }
  } catch (error) {
    return errorResponse(error);
  }
  return null;
}
