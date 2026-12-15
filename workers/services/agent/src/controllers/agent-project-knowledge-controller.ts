import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import type { ProjectDocumentState } from "../interfaces/project-knowledge-repository.js";
import {
  normalizeProjectDocumentPath,
  type ProjectKnowledgeService,
} from "../services/project-knowledge-service.js";

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_DOCUMENT_CONTENT_LENGTH = 8000;
const REQUEST_ID_PATTERN = /^[a-zA-Z0-9_-]{8,100}$/;

function success(data: unknown): Response {
  return jsonResponse({ code: 200, message: "success", data });
}

function positiveInteger(raw: string | null): number | null {
  if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | Response> {
  const contentLength = request.headers.get("content-length");
  if (contentLength && Number(contentLength) > MAX_REQUEST_BYTES) {
    return apiError(413, "请求内容过大");
  }
  if (!request.body) return apiError(400, "请求内容格式不正确");
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return apiError(400, "请求内容格式不正确");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return apiError(400, "请求内容格式不正确");
  }
  return parsed as Record<string, unknown>;
}

export async function handleAgentProjectKnowledgeRequest(
  request: Request,
  service: ProjectKnowledgeService,
  resolveUser: () => Promise<number | Response>,
): Promise<Response | null> {
  const url = new URL(request.url);
  const match = url.pathname.match(/^\/api\/agent\/projects\/(\d+)\/(knowledge|documents(?:\/review)?)$/);
  if (!match) return null;

  const subroute = match[2];
  const validMethod =
    (subroute === "knowledge" && request.method === "GET") ||
    (subroute === "documents" && (request.method === "GET" || request.method === "PUT")) ||
    (subroute === "documents/review" && request.method === "POST");
  if (!validMethod) return null;

  const userId = await resolveUser();
  if (userId instanceof Response) return userId;

  const projectId = positiveInteger(match[1]);
  if (!projectId) return apiError(400, "项目编号无效");

  try {
    if (subroute === "knowledge") {
      const overview = await service.overview(userId, projectId);
      return overview ? success(overview) : apiError(404, "项目不存在");
    }

    if (subroute === "documents" && request.method === "GET") {
      const normalizedPath = normalizeProjectDocumentPath(url.searchParams.get("path"));
      if (!normalizedPath) return apiError(400, "文档路径无效");
      const rawVersion = url.searchParams.get("version");
      let version: number | undefined;
      if (rawVersion !== null && rawVersion !== "") {
        const parsedVersion = positiveInteger(rawVersion);
        if (!parsedVersion) return apiError(400, "文档版本号无效");
        version = parsedVersion;
      }
      const detail = await service.readDocument(userId, projectId, normalizedPath, version);
      if (detail === "project_not_found") return apiError(404, "项目不存在");
      return detail ? success(detail) : apiError(404, "未找到该项目文档");
    }

    if (subroute === "documents" && request.method === "PUT") {
      const body = await readJsonBody(request);
      if (body instanceof Response) return body;
      const normalizedPath = normalizeProjectDocumentPath(body.path);
      if (!normalizedPath) return apiError(400, "文档路径无效");
      const expectedVersion = body.expectedVersion;
      if (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
        return apiError(400, "文档版本号无效");
      }
      const content = typeof body.content === "string" ? body.content.trim() : "";
      if (!content || content.length > MAX_DOCUMENT_CONTENT_LENGTH) {
        return apiError(400, "文档内容不能为空或超过 8000 个字符");
      }
      const requestId = typeof body.requestId === "string" ? body.requestId.trim() : "";
      if (!REQUEST_ID_PATTERN.test(requestId)) return apiError(400, "请求标识无效");
      const state = body.state === undefined ? "proposal" : body.state;
      if (state !== "proposal" && state !== "confirmed") return apiError(400, "文档状态无效");
      const conversationId =
        typeof body.conversationId === "number" && Number.isSafeInteger(body.conversationId) && body.conversationId > 0
          ? body.conversationId
          : 0;

      const outcome = await service.saveDocument({
        userId,
        projectId,
        path: normalizedPath,
        expectedVersion,
        content,
        state,
        conversationId,
        requestId,
      });
      if (outcome.status === "not_found") return apiError(404, "项目不存在");
      if (outcome.status === "locked") return apiError(409, "文档已锁定，请先解除锁定后再编辑");
      if (outcome.status === "version_conflict") return apiError(409, "文档版本已变化，请刷新后重试");
      return success({ revision: outcome.revision });
    }

    if (subroute === "documents/review") {
      const body = await readJsonBody(request);
      if (body instanceof Response) return body;
      const normalizedPath = normalizeProjectDocumentPath(body.path);
      if (!normalizedPath) return apiError(400, "文档路径无效");
      const expectedVersion = body.expectedVersion;
      if (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
        return apiError(400, "文档版本号无效");
      }
      const state = body.state;
      if (state !== "proposal" && state !== "confirmed" && state !== "locked") {
        return apiError(400, "文档状态无效");
      }
      const requestId = typeof body.requestId === "string" ? body.requestId.trim() : "";
      if (!REQUEST_ID_PATTERN.test(requestId)) return apiError(400, "请求标识无效");
      const conversationId =
        typeof body.conversationId === "number" && Number.isSafeInteger(body.conversationId) && body.conversationId > 0
          ? body.conversationId
          : 0;

      const outcome = await service.reviewDocument({
        userId,
        projectId,
        path: normalizedPath,
        expectedVersion,
        state: state as ProjectDocumentState,
        conversationId,
        requestId,
      });
      if (outcome.status === "not_found") return apiError(404, "未找到该项目文档");
      if (outcome.status === "version_conflict") return apiError(409, "文档版本已变化，请刷新后重试");
      if (outcome.status === "locked") return apiError(409, "文档已锁定，请先解除锁定后再编辑");
      return success({ revision: outcome.revision });
    }

    return null;
  } catch (error) {
    console.error("agent.project-knowledge.request-failed", {
      projectId,
      subroute,
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
    return apiError(503, "智能体服务暂不可用");
  }
}
