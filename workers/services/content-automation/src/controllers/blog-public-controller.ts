import { apiError, jsonResponse, projectedAdmin } from "@dinqor/worker-runtime";
import { ArticleContentTooLargeError } from "../interfaces/external-publication.js";
import { BlogPublicService } from "../services/blog-public-service.js";

const MAX_INTERNAL_BODY_BYTES = 8 * 1024;
const MINIAPP_NOTICE_POST_ID = 999_999_001;

function buildMiniappNoticePost(includeContent: boolean) {
  return {
    id: MINIAPP_NOTICE_POST_ID,
    title: "DinQor 内容专栏更新说明",
    summary: "我们正在对专栏文章与图文内容进行整理与排版优化，为你带来更清晰流畅的移动阅读体验。",
    content: includeContent
      ? [
          "## 内容专栏升级中",
          "",
          "感谢你使用 **DinQor** 小程序。",
          "",
          "我们正在对近期发布的文章与图文内容进行统一整理、配图校对与阅读排版优化，期间精选内容将陆续更新上线。",
          "",
          "### 当前可用功能",
          "- **文章与图文阅读**：支持按分类、标签与关键词检索内容，支持图片点击放大预览。",
          "- **个人中心**：支持账号信息查看、消息通知、积分明细、订单与订阅管理。",
          "",
          "如有任何使用问题或建议，可在「我的 → 帮助与反馈」中查看说明。感谢你的耐心等待与支持！",
        ].join("\n")
      : null,
    category: "notice",
    categoryName: "公告",
    coverImage: null,
    postType: "article" as const,
    images: [],
    caption: null,
    tags: ["更新说明", "公告"],
    userId: null,
    author: "DinQor",
    authorHandle: null,
    authorAvatar: null,
    authorVerified: true,
    date: "2026-12-24",
    readTime: "1 min",
    tips: null,
    views: 1,
    status: 1,
    csdnSynced: false,
    juejinSynced: false,
  };
}

function success(data: unknown): Response {
  return jsonResponse({ code: 200, message: "success", data });
}

function parseIntegerParameter(
  params: URLSearchParams,
  name: string,
  defaultValue: number,
): number | null {
  const raw = params.get(name);
  if (raw === null) return defaultValue;
  if (!/^-?\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= -2_147_483_648 && value <= 2_147_483_647
    ? value
    : null;
}

async function readInternalJson(request: Request): Promise<unknown> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_INTERNAL_BODY_BYTES)) {
    throw new Error("request-too-large");
  }
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_INTERNAL_BODY_BYTES) {
        await reader.cancel();
        throw new Error("request-too-large");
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

async function managedCount(request: Request, service: BlogPublicService): Promise<Response> {
  let body: unknown;
  try {
    body = await readInternalJson(request);
  } catch (error) {
    return apiError(error instanceof Error && error.message === "request-too-large" ? 413 : 400,
      error instanceof Error && error.message === "request-too-large" ? "Request body is too large" : "Invalid request body");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return apiError(400, "Invalid request body");
  const userId = (body as Record<string, unknown>).userId;
  if (typeof userId !== "number" || !Number.isSafeInteger(userId) || userId < 1) {
    return apiError(400, "Invalid user ID");
  }
  return jsonResponse({ count: await service.countManagedPosts(userId) });
}

function errorResponse(error: unknown): Response {
  if (error instanceof ArticleContentTooLargeError) {
    return apiError(413, "Article content exceeds the Worker delivery limit");
  }
  return apiError(503, "Content service is temporarily unavailable");
}

export interface BlogPublicRequestOptions {
  miniappArticlesEnabled?: boolean;
}

function isWechatMiniProgramRequest(request: Request): boolean {
  const referer = request.headers.get("referer") ?? "";
  if (/^https:\/\/servicewechat\.com\//i.test(referer)) return true;
  const userAgent = request.headers.get("user-agent") ?? "";
  return /\bminiProgram\b/i.test(userAgent);
}

export async function handleBlogPublicRequest(
  request: Request,
  service: BlogPublicService,
  options: BlogPublicRequestOptions = {},
): Promise<Response | null> {
  const { pathname, searchParams } = new URL(request.url);
  if (request.method === "POST" && pathname === "/api/admin/blog/categories") {
    const admin = projectedAdmin(request);
    if (admin instanceof Response) return admin;
    let body: unknown;
    try { body = await readInternalJson(request); }
    catch (error) { return apiError(error instanceof Error && error.message === "request-too-large" ? 413 : 400, "分类参数无效"); }
    try {
      const category = await service.addCategory(body);
      if (category === null) return apiError(400, "请提供有效的分类标识和名称");
      if (!category) return apiError(409, "分类标识或名称已存在");
      return success(category);
    } catch (error) { return errorResponse(error); }
  }
  if (request.method === "POST" && pathname === "/internal/content/profile/managed-count") {
    try {
      return await managedCount(request, service);
    } catch {
      return apiError(503, "Content service is temporarily unavailable");
    }
  }
  const hideForMiniapp =
    options.miniappArticlesEnabled === false && isWechatMiniProgramRequest(request);

  if (request.method === "POST") {
    const viewMatch = pathname.match(/^\/api\/blog\/posts\/(\d+)\/view$/);
    if (!viewMatch) return null;
    const postId = Number(viewMatch[1]);
    if (!Number.isSafeInteger(postId) || postId < 1) return apiError(400, "Invalid article ID");
    if (hideForMiniapp && postId === MINIAPP_NOTICE_POST_ID) {
      return success({ counted: false });
    }
    try {
      const rawIp = request.headers.get("x-dinqor-client-ip")?.trim();
      const rawUserAgent = request.headers.get("user-agent");
      return success(await service.recordPublicView({
        postId,
        ipAddress: rawIp && rawIp.length <= 45 ? rawIp : null,
        userAgent: rawUserAgent ? rawUserAgent.slice(0, 500) : null,
      }));
    } catch {
      return apiError(503, "Content service is temporarily unavailable");
    }
  }
  if (request.method !== "GET") return null;

  try {
    if (pathname === "/api/blog/posts") {
      const page = parseIntegerParameter(searchParams, "page", 1);
      const size = parseIntegerParameter(searchParams, "size", 10);
      const userId = searchParams.has("userId")
        ? parseIntegerParameter(searchParams, "userId", 0)
        : null;
      if (page === null || size === null) return apiError(400, "Invalid page or size");
      if (searchParams.has("userId") && (userId === null || userId < 1)) {
        return apiError(400, "Invalid user ID");
      }
      if (hideForMiniapp) {
        const current = Math.max(page, 1);
        const normalizedSize = Math.min(Math.max(size, 1), 50);
        const records = current === 1 ? [buildMiniappNoticePost(false)] : [];
        return success({
          records,
          total: 1,
          current,
          pages: 1,
          size: normalizedSize,
          hasMore: false,
        });
      }
      return success(await service.listPublished({
        page,
        size,
        category: searchParams.get("category") ?? "",
        tag: searchParams.get("tag") ?? "",
        search: searchParams.get("search") ?? "",
        userId,
      }));
    }
    const authorMatch = pathname.match(/^\/api\/blog\/authors\/([^/]+)$/);
    if (authorMatch) {
      const handle = authorMatch[1];
      if (!handle || handle.length > 100) return apiError(400, "Invalid author handle");
      const author = await service.getAuthorProfileByHandle(handle);
      return author ? success(author) : apiError(404, "Author not found");
    }
    if (pathname === "/api/blog/posts/recent") {
      const limit = parseIntegerParameter(searchParams, "limit", 5);
      if (limit === null) return apiError(400, "Invalid limit");
      if (hideForMiniapp) return success([buildMiniappNoticePost(false)]);
      return success(await service.recentPublished(limit));
    }
    const postIdMatch = pathname.match(/^\/api\/blog\/posts\/(\d+)$/);
    if (postIdMatch) {
      const postId = Number(postIdMatch[1]);
      if (!Number.isSafeInteger(postId) || postId < 1) return apiError(400, "Invalid article ID");
      if (hideForMiniapp && postId === MINIAPP_NOTICE_POST_ID) {
        return success(buildMiniappNoticePost(true));
      }
      const post = await service.findPublishedPost(postId);
      return post ? success(post) : apiError(404, "文章不存在");
    }
    if (pathname === "/api/blog/categories") {
      if (hideForMiniapp) return success([{ id: "notice", name: "公告", count: 1 }]);
      return success(await service.listCategories());
    }
    if (pathname === "/api/blog/tags") {
      if (hideForMiniapp) return success([{ name: "更新说明", count: 1 }, { name: "公告", count: 1 }]);
      return success(await service.listTags());
    }
    if (pathname === "/api/blog/tags/popular") {
      const limit = parseIntegerParameter(searchParams, "limit", 8);
      if (limit === null) return apiError(400, "Invalid limit");
      if (hideForMiniapp) return success([{ name: "更新说明", count: 1 }, { name: "公告", count: 1 }]);
      return success(await service.listTags(Math.min(Math.max(limit, 1), 50)));
    }
    return null;
  } catch (error) {
    return errorResponse(error);
  }
}
