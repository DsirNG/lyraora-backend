import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import { AgentConversationService } from "../services/agent-conversation-service.js";

type UserResolver = () => Promise<number | Response>;
type JsonObject = Record<string, unknown>;
const MAX_REQUEST_BYTES = 32 * 1024;
const MAX_MESSAGE_LENGTH = 4000;
const DEFAULT_CONVERSATION_PAGE_SIZE = 30;
const MAX_CONVERSATION_PAGE_SIZE = 50;
const MAX_CONVERSATION_PAGE = 1_000_000;
const MAX_CONVERSATION_SEARCH_LENGTH = 100;

function conversationFailure(error: unknown, action: string, conversationId?: number | null): Response {
  const reason = error instanceof Error && /D1_ERROR|SQLITE_/.test(error.message) ? "database"
    : error instanceof SyntaxError ? "invalid-json"
    : error instanceof Error && error.name === "TimeoutError" ? "timeout" : "unexpected";
  console.error("agent.conversation.request-failed", { action, conversationId, reason });
  return apiError(503, "智能体服务暂不可用");
}

function success(data: unknown): Response {
  return jsonResponse({ code: 200, message: "success", data });
}

async function readJsonBody(request: Request): Promise<JsonObject | Response> {
  const contentLength = request.headers.get("content-length");
  if (contentLength && Number(contentLength) > MAX_REQUEST_BYTES) return apiError(413, "请求内容过大");
  if (!request.body) return apiError(400, "请求内容格式不正确");
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    return apiError(400, "请求内容格式不正确");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return apiError(400, "请求内容格式不正确");
  return value as JsonObject;
}

function positiveId(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function positiveQueryInteger(value: string | null, fallback: number): number | null {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export async function handleAgentConversationRequest(
  request: Request,
  service: AgentConversationService,
  resolveUser: UserResolver,
): Promise<Response | null> {
  const url = new URL(request.url);
  const basePath = "/api/agent/conversations";

  if (request.method === "GET") {
    const sharedMatch = url.pathname.match(/^\/api\/agent\/conversations\/shared\/([^/]+)$/);
    if (sharedMatch) {
      try {
        const result = await service.getShared(sharedMatch[1]);
        return result ? success(result) : apiError(404, "分享链接无效或已失效");
      } catch (error) {
        return conversationFailure(error, "shared");
      }
    }
  }

  const projects = url.pathname === "/api/agent/projects";
  const collectionRoute = url.pathname === basePath;
  const itemMatch = url.pathname.match(/^\/api\/agent\/conversations\/(\d+)(?:\/(messages|share|pin|read|fork|title|rewind|project))?$/);
  if (!projects && !collectionRoute && !(request.method === "POST" && url.pathname === basePath) && !itemMatch) return null;
  const userId = await resolveUser();
  if (userId instanceof Response) return userId;

  try {
    if (projects && request.method === "GET") {
      const page = positiveQueryInteger(url.searchParams.get("page"),1);
      if (!page || page > MAX_CONVERSATION_PAGE) return apiError(400,"分页无效");
      return success(await service.projects(userId,page));
    }
    if (projects && request.method === "POST") {
      const body = await readJsonBody(request);
      if (body instanceof Response) return body;
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name || name.length > 80 || /[\x00-\x1f]/.test(name)) return apiError(400,"项目名称无效");
      const project = await service.createProject(userId,name);
      return project ? success(project) : apiError(409,"项目创建失败");
    }
    if (request.method === "GET" && collectionRoute) {
      const page = positiveQueryInteger(url.searchParams.get("page"), 1);
      const size = positiveQueryInteger(url.searchParams.get("size"), DEFAULT_CONVERSATION_PAGE_SIZE);
      const searchText = (url.searchParams.get("search") ?? "").trim();
      if (page === null || page > MAX_CONVERSATION_PAGE
        || size === null || size > MAX_CONVERSATION_PAGE_SIZE
        || searchText.length > MAX_CONVERSATION_SEARCH_LENGTH) {
        return apiError(400, "会话分页参数无效");
      }
      const projectId = url.searchParams.has("projectId") ? positiveId(url.searchParams.get("projectId")!) : undefined;
      if (projectId === null) return apiError(400,"项目编号无效");
      return success(await service.list(userId, page, size, searchText || null, projectId));
    }
    if (request.method === "POST" && collectionRoute) {
      const body = await readJsonBody(request);
      if (body instanceof Response) return body;
      if (body.content !== undefined && body.content !== null && typeof body.content !== "string") {
        return apiError(400, "请求内容格式不正确");
      }
      const content = typeof body.content === "string" ? body.content.trim() : "";
      if (content.length > MAX_MESSAGE_LENGTH) return apiError(400, "消息内容不能超过 4000 个字符");
      if (body.attachments !== undefined && body.attachments !== null
        && (!Array.isArray(body.attachments) || body.attachments.length > 5)) {
        return apiError(400, "附件信息无效");
      }
      if (!content && (!Array.isArray(body.attachments) || body.attachments.length === 0)) {
        return apiError(400, "消息内容和附件不能同时为空");
      }
      if (body.projectId !== undefined) {
        if (typeof body.projectId !== "number" || !Number.isSafeInteger(body.projectId) || body.projectId <= 0
          || typeof body.requestId !== "string" || !/^[a-zA-Z0-9_-]{16,100}$/.test(body.requestId)) return apiError(400,"项目参数无效");
        const detail = await service.create(userId,content,body.projectId,body.requestId);
        return detail ? success(detail) : apiError(409,"项目不存在或会话已变化");
      }
      const created = await service.create(userId, content);
      return created ? success(created) : apiError(503, "智能体服务暂不可用");
    }

    if (!itemMatch) return null;
    const conversationId = positiveId(itemMatch[1]);
    if (!conversationId) return apiError(400, "会话 ID 无效");
    const action = itemMatch[2];
    if (request.method === "PUT" && action === "project") {
      const body = await readJsonBody(request);
      if (body instanceof Response) return body;
      const valid = (v:unknown): v is number | null => v === null || (typeof v === "number" && Number.isSafeInteger(v) && v > 0);
      if (!valid(body.from) || !valid(body.to) || body.from === body.to) return apiError(400,"移动参数无效");
      return await service.moveProject(userId,conversationId,body.from,body.to)
        ? success({id:conversationId,projectId:body.to}) : apiError(409,"会话正在运行、归属已变化或项目不可用");
    }
    if (request.method === "POST" && (action === "fork" || action === "title" || action === "rewind")) {
      const body = await readJsonBody(request);
      if (body instanceof Response) return body;
      if (action === "rewind") {
        if (typeof body.messageId !== "number" || !Number.isSafeInteger(body.messageId) || body.messageId <= 0) {
          return apiError(400, "消息 ID 无效");
        }
        const result = await service.rewind(userId, conversationId, body.messageId);
        if (result.status === "conflict") return apiError(409, "对话已变化或包含工具执行记录，请刷新后使用分支编辑");
        if (result.status === "running") return apiError(409, "对话正在执行中，请先停止后再编辑");
        return result.detail ? success(result.detail) : apiError(404, "消息不存在");
      }
      if (action === "title") {
        if (typeof body.title !== "string" || !body.title.trim() || body.title.trim().length > 100) {
          return apiError(400, "会话标题须为 1 至 100 个字符");
        }
        const row = await service.rename(userId, conversationId, body.title.trim());
        return row ? success(row) : apiError(404, "会话不存在");
      }
      if (typeof body.messageId !== "number" || !Number.isSafeInteger(body.messageId) || body.messageId <= 0
        || typeof body.requestId !== "string" || !/^[a-zA-Z0-9_-]{16,100}$/.test(body.requestId)
        || typeof body.content !== "string" || !body.content.trim() || body.content.length > MAX_MESSAGE_LENGTH) {
        return apiError(400, "分支消息参数无效");
      }
      const result = await service.fork(userId, conversationId, body.messageId, body.requestId, body.content);
      return result ? success(result) : apiError(404, "会话或用户消息不存在");
    }
    if (request.method === "GET" && !action) {
      const result = await service.get(userId, conversationId);
      return result ? success(result) : apiError(404, "会话不存在");
    }
    if (request.method === "GET" && action === "messages") {
      const result = await service.listMessages(userId, conversationId);
      return result ? success(result) : apiError(404, "会话不存在");
    }
    if (request.method === "POST" && action === "read") {
      const row = await service.markRead(userId, conversationId);
      return row ? success(row) : apiError(404, "会话不存在");
    }
    if (request.method === "POST" && action === "pin") {
      const row = await service.setPinned(userId, conversationId, true);
      return row ? success(row) : apiError(404, "会话不存在");
    }
    if (request.method === "DELETE" && action === "pin") {
      const row = await service.setPinned(userId, conversationId, false);
      return row ? success(row) : apiError(404, "会话不存在");
    }
    if (request.method === "POST" && action === "share") {
      const shareToken = await service.enableShare(userId, conversationId);
      if (shareToken === undefined) return apiError(404, "会话不存在");
      return shareToken ? success(shareToken) : apiError(503, "智能体服务暂不可用");
    }
    if (request.method === "DELETE" && action === "share") {
      return await service.disableShare(userId, conversationId) ? success(null) : apiError(404, "会话不存在");
    }
    return null;
  } catch (error) {
    return conversationFailure(error, itemMatch ? itemMatch[2] ?? "detail" : "collection",
      itemMatch ? positiveId(itemMatch[1]) : undefined);
  }
}
