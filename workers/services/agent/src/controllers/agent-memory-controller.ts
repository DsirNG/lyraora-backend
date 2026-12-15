import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import { AgentMemoryError, AgentMemoryService, MAX_MEMORIES } from "../services/agent-memory-service.js";

type UserResolver = () => Promise<number | Response>;
const MAX_BODY_BYTES = 32 * 1024;

interface MemoryUpsertInput {
  memoryKey: string;
  kind: string;
  content: string;
  tags: string;
}

function success(data: unknown): Response {
  return jsonResponse({ code: 200, message: "success", data });
}

async function readBodyWithinLimit(request: Request): Promise<string | Response> {
  const contentLength = request.headers.get("content-length");
  if (contentLength && Number(contentLength) > MAX_BODY_BYTES) return apiError(413, "请求内容过大");
  if (!request.body) return apiError(400, "请求内容格式不正确");

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_BODY_BYTES) {
        await reader.cancel();
        return apiError(413, "请求内容过大");
      }
      chunks.push(value);
    }
  } catch {
    return apiError(400, "请求内容格式不正确");
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return apiError(400, "请求内容格式不正确");
  }
}

async function readMemoryInput(request: Request, pathKey?: string): Promise<MemoryUpsertInput | Response> {
  let value: unknown;
  try {
    const text = await readBodyWithinLimit(request);
    if (text instanceof Response) return text;
    value = JSON.parse(text);
  } catch {
    return apiError(400, "请求内容格式不正确");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return apiError(400, "请求内容格式不正确");
  const body = value as Record<string, unknown>;
  const memoryKey = pathKey ?? (typeof body.memoryKey === "string" ? body.memoryKey : "");
  if (!memoryKey.trim() || typeof body.content !== "string") {
    return apiError(400, "请求内容格式不正确");
  }
  if (body.kind !== undefined && typeof body.kind !== "string") {
    return apiError(400, "记忆类型格式不正确");
  }
  if (body.tags !== undefined && typeof body.tags !== "string") {
    return apiError(400, "记忆标签格式不正确");
  }
  return {
    memoryKey,
    kind: typeof body.kind === "string" ? body.kind : "FACT",
    content: body.content,
    tags: typeof body.tags === "string" ? body.tags : "",
  };
}

/** Authenticated owner-scoped HTTP contract for viewing, editing, and deleting long-term Agent memories. */
export async function handleAgentMemoryRequest(
  request: Request,
  service: AgentMemoryService,
  resolveUser: UserResolver,
): Promise<Response | null> {
  const url = new URL(request.url);
  const basePath = "/api/agent/memories";
  const isCollection = url.pathname === basePath;
  const itemMatch = url.pathname.match(/^\/api\/agent\/memories\/([^/]+)$/);
  if (!isCollection && !itemMatch) return null;

  const allowed = (isCollection && (request.method === "GET" || request.method === "POST"))
    || (itemMatch && (request.method === "PUT" || request.method === "DELETE"));
  if (!allowed) return null;

  const userId = await resolveUser();
  if (userId instanceof Response) return userId;

  let decodedKey = "";
  if (itemMatch) {
    try {
      decodedKey = decodeURIComponent(itemMatch[1]).trim();
    } catch {
      return apiError(400, "记忆标识格式不正确");
    }
    if (!decodedKey || decodedKey.length > 120) return apiError(400, "记忆标识格式不正确");
  }

  try {
    if (request.method === "GET" && isCollection) {
      return success(await service.listSummary(userId, MAX_MEMORIES));
    }
    if (request.method === "DELETE" && itemMatch) {
      return await service.forget(userId, decodedKey)
        ? success(null)
        : apiError(404, "记忆不存在或已删除");
    }
    const input = await readMemoryInput(request, itemMatch ? decodedKey : undefined);
    if (input instanceof Response) return input;
    const saved = await service.remember(userId, input.memoryKey, input.kind, input.content, null, input.tags);
    return success(saved);
  } catch (error) {
    if (error instanceof AgentMemoryError) return apiError(400, error.message);
    return apiError(503, "智能体服务暂不可用");
  }
}
