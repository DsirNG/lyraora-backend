import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import {
  HOT_TOPIC_PLATFORMS,
  type HotTopicPlatform,
  type HotTopicVerdict,
  type HotTopicsQuery,
} from "../interfaces/hot-topics.js";
import { HotTopicsError, HotTopicsService } from "../services/hot-topics-service.js";

/**
 * 今日爆款选题路由。
 *
 * 鉴权分工（与既有 content-automation 路由一致）：
 * - 全部路由都先经过 createBusinessService 的服务令牌校验
 *   （x-dinqor-service-token，静态令牌或 CLUSTER_INTERNAL_SECRET 签发的
 *   audience=content-automation 的短期令牌），未通过直接 401；
 * - 用户 API（/api/hot-topics/*）经 Gateway 转发，Gateway 校验登录态后
 *   注入可信的 x-user-id，本层只读该头并做属主隔离；
 * - 内部 API（/internal/hot-topics/*）只供 Agent 服务调用，userId 在
 *   请求体中，且不经 Gateway 暴露。
 * 功能未启用（HOT_TOPICS_ENABLED 非 true）时所有端点返回 503。
 */

const MAX_BODY_BYTES = 64 * 1024;
const USER_ID = /^[1-9]\d{0,17}$/;
const VERDICTS = new Set<string>(["recommend", "format", "caution"]);

function success(data: unknown): Response {
  return jsonResponse({ code: 200, message: "success", data });
}

function userIdFromHeader(request: Request): number | null {
  const raw = request.headers.get("x-user-id")?.trim() ?? "";
  if (!USER_ID.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function parseQueryParams(params: {
  platform?: string | null;
  verdict?: string | null;
  topic?: string | null;
  niche?: string | null;
  limit?: string | number | null;
}): HotTopicsQuery | Response {
  const query: HotTopicsQuery = {};
  if (params.platform) {
    if (!(HOT_TOPIC_PLATFORMS as readonly string[]).includes(params.platform)) {
      return apiError(400, "平台参数不正确");
    }
    query.platform = params.platform as HotTopicPlatform;
  }
  if (params.verdict) {
    if (!VERDICTS.has(params.verdict)) return apiError(400, "判定筛选参数不正确");
    query.verdict = params.verdict as HotTopicVerdict;
  }
  if (params.topic?.trim()) query.topic = params.topic.trim().slice(0, 100);
  if (typeof params.niche === "string" && params.niche.trim()) {
    query.niche = params.niche.trim().slice(0, 200);
  }
  if (params.limit !== undefined && params.limit !== null && params.limit !== "") {
    const limit = typeof params.limit === "number" ? params.limit : Number(params.limit);
    if (!Number.isSafeInteger(limit) || limit < 1) {
      return apiError(400, "条数参数不正确");
    }
    query.limit = limit;
  }
  return query;
}

async function readBody(request: Request): Promise<Record<string, unknown> | Response> {
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
    return apiError(413, "请求内容过大");
  }
  if (!request.body) return {};
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return apiError(413, "请求内容过大");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (size === 0) return {};
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : apiError(400, "请求内容格式不正确");
  } catch {
    return apiError(400, "请求内容格式不正确");
  }
}

function bodyUserId(body: Record<string, unknown>): number | null {
  return typeof body.userId === "number" &&
    Number.isSafeInteger(body.userId) &&
    body.userId >= 1
    ? body.userId
    : null;
}

export async function handleHotTopicsRequest(
  request: Request,
  service: HotTopicsService,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  const isUserRoute = path === "/api/hot-topics/boards" || path.startsWith("/api/hot-topics/saved");
  const isInternalRoute = path.startsWith("/internal/hot-topics/");
  if (!isUserRoute && !isInternalRoute) return null;

  try {
    // ---- 用户 API ----
    if (request.method === "GET" && path === "/api/hot-topics/boards") {
      if (userIdFromHeader(request) === null) return apiError(401, "未登录或登录已过期");
      const query = parseQueryParams({
        platform: url.searchParams.get("platform"),
        verdict: url.searchParams.get("verdict"),
        niche: url.searchParams.get("niche"),
        limit: url.searchParams.get("limit"),
      });
      if (query instanceof Response) return query;
      return success(await service.boards(query));
    }
    if (request.method === "GET" && path === "/api/hot-topics/saved") {
      const userId = userIdFromHeader(request);
      if (userId === null) return apiError(401, "未登录或登录已过期");
      return success(await service.listSaved(userId));
    }
    if (request.method === "POST" && path === "/api/hot-topics/saved") {
      const userId = userIdFromHeader(request);
      if (userId === null) return apiError(401, "未登录或登录已过期");
      const body = await readBody(request);
      if (body instanceof Response) return body;
      return success(await service.save(userId, body.topic));
    }
    if (request.method === "DELETE" && path.startsWith("/api/hot-topics/saved/")) {
      const userId = userIdFromHeader(request);
      if (userId === null) return apiError(401, "未登录或登录已过期");
      const id = decodeURIComponent(path.slice("/api/hot-topics/saved/".length));
      if (!id || id.includes("/")) return apiError(404, "保存的选题不存在");
      return success(await service.deleteSaved(userId, id));
    }

    // ---- 内部 API（Agent -> content-automation）----
    if (request.method === "POST" && path === "/internal/hot-topics/query") {
      const body = await readBody(request);
      if (body instanceof Response) return body;
      const owner = bodyUserId(body);
      if (owner === null) return apiError(400, "用户参数非法");
      const query = parseQueryParams({
        platform: typeof body.platform === "string" ? body.platform : null,
        verdict: typeof body.verdict === "string" ? body.verdict : null,
        topic: typeof body.topic === "string" ? body.topic : null,
        niche: typeof body.niche === "string" ? body.niche : null,
        limit: typeof body.limit === "number" ? body.limit : null,
      });
      if (query instanceof Response) return query;
      return jsonResponse(await service.queryFlat(query, owner));
    }
    if (request.method === "POST" && path === "/internal/hot-topics/save") {
      const body = await readBody(request);
      if (body instanceof Response) return body;
      const userId = bodyUserId(body);
      if (userId === null) return apiError(400, "用户参数非法");
      return jsonResponse(await service.save(userId, body.topic));
    }
    if (request.method === "POST" && path === "/internal/hot-topics/refresh") {
      const body = await readBody(request);
      if (body instanceof Response) return body;
      const summary = await service.refresh(true);
      return jsonResponse(summary ?? { refreshed: [], generatedAt: new Date().toISOString() });
    }

    return apiError(404, "接口不存在");
  } catch (error) {
    if (error instanceof HotTopicsError) {
      return apiError(error.status, error.message);
    }
    console.error("hot-topics.request_failed", {
      path,
      method: request.method,
      error: error instanceof Error ? error.message.slice(0, 200) : "unknown error",
    });
    return apiError(503, "爆款选题服务暂时不可用");
  }
}
