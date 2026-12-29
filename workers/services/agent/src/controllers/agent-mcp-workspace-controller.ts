import { apiError, jsonResponse, type D1Binding } from "@dinqor/worker-runtime";
import type { AgentImageMediaPort } from "../interfaces/agent-image-media-port.js";
import { AgentConversationAccessError, type AgentConversationService } from "../services/agent-conversation-service.js";
import {
  normalizeProjectDocumentPath,
  type ProjectKnowledgeService,
} from "../services/project-knowledge-service.js";

const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_MCP_DOCUMENT_CHARS = 32_000;
const MAX_MESSAGE_CONTENT_PREVIEW_CHARS = 16_000;
const MAX_MEDIA_BATCH_IDS = 12;
const MAX_GALLERY_RESOLVE_IDS = 24;
const MAX_INLINE_IMAGE_BYTES = 2_500_000;
const MAX_INLINE_IMAGE_COUNT = 2;
const REQUEST_ID_PATTERN = /^[a-zA-Z0-9._:-]{8,160}$/;

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function resolveAssetMap(
  media: Pick<AgentImageMediaPort, "findOwned"> | undefined,
  userId: number,
  assetIds: number[],
): Promise<Map<number, {
  assetId: number;
  title: string;
  url: string;
  contentType: string;
  width: number | null;
  height: number | null;
  size: number | null;
}>> {
  const map = new Map<number, {
    assetId: number;
    title: string;
    url: string;
    contentType: string;
    width: number | null;
    height: number | null;
    size: number | null;
  }>();
  if (!media || assetIds.length === 0) return map;
  const batchSize = 6;
  for (let i = 0; i < assetIds.length; i += batchSize) {
    const chunk = assetIds.slice(i, i + batchSize);
    const settled = await Promise.all(
      chunk.map(async (id) => {
        try {
          const asset = await media.findOwned(userId, id);
          if (!asset) return null;
          return {
            assetId: asset.id,
            title: asset.originalName || `#${asset.id}`,
            url: asset.publicUrl || asset.url,
            contentType: asset.contentType,
            width: asset.width,
            height: asset.height,
            size: typeof asset.size === "number" ? asset.size : null,
          };
        } catch {
          return null;
        }
      }),
    );
    for (const item of settled) {
      if (item) map.set(item.assetId, item);
    }
  }
  return map;
}

async function enrichGalleryMessageContents(
  messages: Array<Record<string, unknown>>,
  media: Pick<AgentImageMediaPort, "findOwned"> | undefined,
  userId: number,
): Promise<void> {
  if (!media || messages.length === 0) return;
  const parsedGalleries: Array<{ msg: Record<string, unknown>; payload: Record<string, unknown>; items: Array<Record<string, unknown>> }> = [];
  const neededIds = new Set<number>();

  for (const msg of messages) {
    if (msg.kind !== "artifact" || typeof msg.content !== "string") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(msg.content);
    } catch {
      continue;
    }
    if (!isObject(parsed) || parsed.kind !== "gallery" || !Array.isArray(parsed.items)) continue;
    const items = parsed.items.filter((item): item is Record<string, unknown> => isObject(item));
    let hasUnresolved = false;
    for (const item of items) {
      const assetId = positiveInteger(item.assetId);
      const hasUrl = typeof item.url === "string" && item.url.trim().length > 0;
      if (assetId && !hasUrl) {
        hasUnresolved = true;
        if (neededIds.size < MAX_GALLERY_RESOLVE_IDS) neededIds.add(assetId);
      }
    }
    if (hasUnresolved) {
      parsedGalleries.push({ msg, payload: parsed, items });
    }
  }

  if (neededIds.size === 0) return;
  const resolved = await resolveAssetMap(media, userId, Array.from(neededIds));
  if (resolved.size === 0) return;

  for (const entry of parsedGalleries) {
    let changed = false;
    for (const item of entry.items) {
      const assetId = positiveInteger(item.assetId);
      const hasUrl = typeof item.url === "string" && item.url.trim().length > 0;
      if (!assetId || hasUrl) continue;
      const asset = resolved.get(assetId);
      if (!asset) continue;
      item.url = asset.url;
      if (item.contentType === undefined) item.contentType = asset.contentType;
      if (item.width === undefined && asset.width !== null) item.width = asset.width;
      if (item.height === undefined && asset.height !== null) item.height = asset.height;
      changed = true;
    }
    if (changed) {
      entry.msg.content = JSON.stringify(entry.payload);
    }
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Response);
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

async function readBody(request: Request): Promise<Record<string, unknown> | Response> {
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > MAX_REQUEST_BYTES)) {
    return apiError(413, "请求内容过大");
  }
  const reader = request.body?.getReader();
  if (!reader) return apiError(400, "请求内容格式不正确");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_REQUEST_BYTES) {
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
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return isObject(parsed) ? parsed : apiError(400, "请求内容格式不正确");
  } catch {
    return apiError(400, "请求内容格式不正确");
  }
}

/**
 * Owner-scoped internal RPC surface called by Platform Integration's unified MCP server.
 * Caller authenticity is enforced upstream by `createBusinessService("agent", ...)`.
 */
export async function handleAgentMcpWorkspaceRequest(
  request: Request,
  db: D1Binding,
  conversations: AgentConversationService,
  projectKnowledge: ProjectKnowledgeService,
  media?: Pick<AgentImageMediaPort, "findOwned" | "readOwned">,
): Promise<Response | null> {
  if (request.method !== "POST" || new URL(request.url).pathname !== "/internal/platform-integration/mcp/agent") {
    return null;
  }

  const body = await readBody(request);
  if (body instanceof Response) return body;

  const userId = positiveInteger(body.userId);
  if (!userId) return apiError(400, "用户身份参数非法");

  try {
    switch (body.operation) {
      case "list_conversations": {
        const page = boundedInteger(body.page, 1, 1, 1_000);
        const size = boundedInteger(body.size, 20, 1, 50);
        const search = typeof body.search === "string" ? body.search.trim().slice(0, 100) : "";
        let projectId: number | undefined;
        if (body.projectId !== undefined && body.projectId !== null) {
          const parsedProject = positiveInteger(body.projectId);
          if (!parsedProject) return apiError(400, "项目编号无效");
          projectId = parsedProject;
        }
        return jsonResponse(await conversations.list(userId, page, size, search || null, projectId));
      }

      case "get_conversation": {
        const conversationId = positiveInteger(body.conversationId);
        if (!conversationId) return apiError(400, "会话编号无效");
        const detail = await conversations.get(userId, conversationId);
        if (!detail) return apiError(404, "会话不存在");
        const includeTraces = body.includeTraces === true;
        const visibleKinds = new Set(["message", "answer", "compaction", "artifact", "plan", "quiz"]);
        const filtered = (detail.messages as Array<Record<string, unknown>>).filter((msg) => {
          if (includeTraces) return true;
          const kind = typeof msg.kind === "string" ? msg.kind : "message";
          return visibleKinds.has(kind);
        });
        const limit = boundedInteger(body.limit, 40, 1, 80);
        const totalMessages = filtered.length;
        const hasExplicitOffset = typeof body.offset === "number" && Number.isSafeInteger(body.offset) && body.offset >= 0;
        const start = hasExplicitOffset
          ? Math.min(body.offset as number, totalMessages)
          : Math.max(0, totalMessages - limit);
        const rawSlice = filtered.slice(start, start + limit).map((msg) => ({ ...msg }));
        await enrichGalleryMessageContents(rawSlice, media, userId);
        const slice = rawSlice.map((msg) => {
          const rawContent = typeof msg.content === "string" ? msg.content : "";
          const truncated = rawContent.length > MAX_MESSAGE_CONTENT_PREVIEW_CHARS;
          return {
            id: msg.id,
            runVersion: msg.runVersion,
            role: msg.role,
            kind: msg.kind,
            content: truncated ? `${rawContent.slice(0, MAX_MESSAGE_CONTENT_PREVIEW_CHARS)}…[truncated]` : rawContent,
            ...(truncated ? { truncated: true, originalLength: rawContent.length } : {}),
            ...(Array.isArray(msg.attachments) && msg.attachments.length > 0 ? { attachments: msg.attachments } : {}),
            createdAt: msg.createdAt,
          };
        });
        return jsonResponse({
          conversation: detail.conversation,
          totalMessages,
          offset: start,
          returnedMessages: slice.length,
          nextOffset: start + slice.length < totalMessages ? start + slice.length : null,
          messages: slice,
        });
      }

      case "list_projects": {
        const page = boundedInteger(body.page, 1, 1, 1_000);
        return jsonResponse(await conversations.projects(userId, page));
      }

      case "create_project": {
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (!name || name.length > 80 || /[\x00-\x1f]/.test(name)) {
          return apiError(400, "项目名称须为 1 至 80 个有效字符");
        }
        const created = await conversations.createProject(userId, name);
        return created ? jsonResponse(created) : apiError(409, "项目已存在或创建失败");
      }

      case "bind_conversation_project": {
        const conversationId = positiveInteger(body.conversationId);
        if (!conversationId) return apiError(400, "会话编号无效");
        let targetProjectId: number | null = null;
        if (body.projectId !== null && body.projectId !== undefined) {
          targetProjectId = positiveInteger(body.projectId);
          if (!targetProjectId) return apiError(400, "目标项目编号无效");
        }
        const detail = await conversations.get(userId, conversationId);
        if (!detail) return apiError(404, "会话不存在");
        const currentProjectId =
          typeof detail.conversation.projectId === "number" && detail.conversation.projectId > 0
            ? detail.conversation.projectId
            : null;
        if (currentProjectId === targetProjectId) {
          return jsonResponse({ id: conversationId, projectId: targetProjectId, unchanged: true });
        }
        const moved = await conversations.moveProject(userId, conversationId, currentProjectId, targetProjectId);
        return moved
          ? jsonResponse({ id: conversationId, projectId: targetProjectId, moved: true })
          : apiError(409, "会话正在运行、项目不存在或归属已变化");
      }

      case "get_project_knowledge": {
        const projectId = positiveInteger(body.projectId);
        if (!projectId) return apiError(400, "项目编号无效");
        const overview = await projectKnowledge.overview(userId, projectId);
        return overview ? jsonResponse(overview) : apiError(404, "项目不存在");
      }

      case "read_project_document": {
        const projectId = positiveInteger(body.projectId);
        if (!projectId) return apiError(400, "项目编号无效");
        const normalizedPath = normalizeProjectDocumentPath(body.path);
        if (!normalizedPath) return apiError(400, "文档路径无效");
        let version: number | undefined;
        if (body.version !== undefined && body.version !== null) {
          const parsedVersion = positiveInteger(body.version);
          if (!parsedVersion) return apiError(400, "文档版本号无效");
          version = parsedVersion;
        }
        const detail = await projectKnowledge.readDocument(userId, projectId, normalizedPath, version);
        if (detail === "project_not_found") return apiError(404, "项目不存在");
        return detail ? jsonResponse(detail) : apiError(404, "未找到该项目文档");
      }

      case "save_project_document": {
        const projectId = positiveInteger(body.projectId);
        if (!projectId) return apiError(400, "项目编号无效");
        const normalizedPath = normalizeProjectDocumentPath(body.path);
        if (!normalizedPath) return apiError(400, "文档路径无效");
        if (typeof body.expectedVersion !== "number" || !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 0) {
          return apiError(400, "expectedVersion 须为非负整数（新建传 0，更新传当前版本号）");
        }
        const content = typeof body.content === "string" ? body.content.trim() : "";
        if (!content || content.length > MAX_MCP_DOCUMENT_CHARS) {
          return apiError(400, `文档内容不能为空且不超过 ${MAX_MCP_DOCUMENT_CHARS} 个字符`);
        }
        const state = body.state === "confirmed" ? "confirmed" : "proposal";
        const requestId = typeof body.requestId === "string" && REQUEST_ID_PATTERN.test(body.requestId)
          ? body.requestId
          : `mcp-doc-${crypto.randomUUID()}`;
        const conversationId = positiveInteger(body.conversationId) ?? 0;
        const outcome = await projectKnowledge.saveDocument({
          userId,
          projectId,
          path: normalizedPath,
          expectedVersion: body.expectedVersion,
          content,
          state,
          conversationId,
          requestId,
        });
        if (outcome.status === "not_found") return apiError(404, "项目不存在");
        if (outcome.status === "locked") return apiError(409, "文档已锁定，请先将状态改为 confirmed 或 proposal 后再编辑");
        if (outcome.status === "version_conflict") return apiError(409, "文档版本已变化，请先重新读取最新版本号后再保存");
        return jsonResponse({ revision: outcome.revision });
      }

      case "review_project_document": {
        const projectId = positiveInteger(body.projectId);
        if (!projectId) return apiError(400, "项目编号无效");
        const normalizedPath = normalizeProjectDocumentPath(body.path);
        if (!normalizedPath) return apiError(400, "文档路径无效");
        const expectedVersion = positiveInteger(body.expectedVersion);
        if (!expectedVersion) return apiError(400, "expectedVersion 须为正整数");
        const state = body.state;
        if (state !== "proposal" && state !== "confirmed" && state !== "locked") {
          return apiError(400, "文档状态须为 proposal、confirmed 或 locked");
        }
        const requestId = typeof body.requestId === "string" && REQUEST_ID_PATTERN.test(body.requestId)
          ? body.requestId
          : `mcp-review-${crypto.randomUUID()}`;
        const conversationId = positiveInteger(body.conversationId) ?? 0;
        const outcome = await projectKnowledge.reviewDocument({
          userId,
          projectId,
          path: normalizedPath,
          expectedVersion,
          state,
          conversationId,
          requestId,
        });
        if (outcome.status === "not_found") return apiError(404, "未找到该项目文档");
        if (outcome.status === "locked") return apiError(409, "文档已锁定");
        if (outcome.status === "version_conflict") return apiError(409, "文档版本已变化，请先读取最新版本");
        return jsonResponse({ revision: outcome.revision });
      }

      case "search_project_history": {
        const projectId = positiveInteger(body.projectId);
        if (!projectId) return apiError(400, "项目编号无效");
        const owned = await db
          .prepare("SELECT id, name FROM agent_project WHERE id = ? AND user_id = ?")
          .bind(projectId, userId)
          .first<{ id: number; name: string }>();
        if (!owned) return apiError(404, "项目不存在");
        const query = typeof body.query === "string" ? body.query.trim().slice(0, 120) : "";
        const limit = boundedInteger(body.limit, 8, 1, 15);
        const filterConversationId =
          body.conversationId !== undefined && body.conversationId !== null
            ? positiveInteger(body.conversationId)
            : null;
        if (body.conversationId !== undefined && body.conversationId !== null && !filterConversationId) {
          return apiError(400, "会话编号无效");
        }
        const rows = query
          ? await db
              .prepare(
                `SELECT c.id AS conversationId, c.title AS conversationTitle,
                  m.id AS messageId, m.role, length(m.content) AS totalLength,
                  substr(m.content, max(1, instr(lower(m.content), lower(?)) - 140), 480) AS excerpt,
                  m.created_at AS createdAt
                FROM agent_project_binding b
                JOIN agent_conversation c ON c.id = b.conversation_id
                JOIN agent_message m ON m.conversation_id = c.id
                WHERE b.project_id = ? AND c.user_id = ?
                  AND (? IS NULL OR c.id = ?)
                  AND m.kind IN ('message', 'answer')
                  AND m.role IN ('user', 'assistant')
                  AND instr(lower(m.content), lower(?)) > 0
                ORDER BY m.id DESC
                LIMIT ?`,
              )
              .bind(query, projectId, userId, filterConversationId, filterConversationId, query, limit)
              .all<Record<string, unknown>>()
          : await db
              .prepare(
                `SELECT c.id AS conversationId, c.title AS conversationTitle,
                  m.id AS messageId, m.role, length(m.content) AS totalLength,
                  substr(m.content, 1, 480) AS excerpt,
                  m.created_at AS createdAt
                FROM agent_project_binding b
                JOIN agent_conversation c ON c.id = b.conversation_id
                JOIN agent_message m ON m.conversation_id = c.id
                WHERE b.project_id = ? AND c.user_id = ?
                  AND (? IS NULL OR c.id = ?)
                  AND m.kind IN ('message', 'answer')
                  AND m.role IN ('user', 'assistant')
                ORDER BY m.id DESC
                LIMIT ?`,
              )
              .bind(projectId, userId, filterConversationId, filterConversationId, limit)
              .all<Record<string, unknown>>();
        return jsonResponse({ project: owned, hits: rows.results });
      }

      case "get_media_asset": {
        if (!media) return apiError(503, "媒体素材服务暂不可用");
        const singleId = positiveInteger(body.assetId);
        const batchRaw = Array.isArray(body.assetIds) ? body.assetIds : null;
        if (!singleId && (!batchRaw || batchRaw.length === 0)) {
          return apiError(400, "请提供有效的 assetId 或 assetIds");
        }
        const uniqueIds: number[] = [];
        const seen = new Set<number>();
        const sourceList = singleId ? [singleId] : batchRaw!;
        for (const entry of sourceList) {
          const parsed = positiveInteger(entry);
          if (!parsed) return apiError(400, "素材编号必须为正整数");
          if (!seen.has(parsed)) {
            seen.add(parsed);
            uniqueIds.push(parsed);
            if (uniqueIds.length > MAX_MEDIA_BATCH_IDS) {
              return apiError(400, `单次最多查询 ${MAX_MEDIA_BATCH_IDS} 个素材`);
            }
          }
        }
        const resolvedMap = await resolveAssetMap(media, userId, uniqueIds);
        const assets: Array<Record<string, unknown>> = [];
        const missingAssetIds: number[] = [];
        for (const id of uniqueIds) {
          const found = resolvedMap.get(id);
          if (found) assets.push({ ...found });
          else missingAssetIds.push(id);
        }
        if (singleId && assets.length === 0) {
          return apiError(404, "素材图片不存在或无权访问");
        }

        const includeImage = typeof body.includeImage === "boolean" ? body.includeImage : Boolean(singleId);
        const inlineImages: Array<{ assetId: number; mimeType: string; dataBase64: string; byteLength: number }> = [];
        if (includeImage && typeof media.readOwned === "function") {
          let totalInlineBytes = 0;
          for (const item of assets) {
            const assetId = item.assetId as number;
            const contentType = typeof item.contentType === "string" ? item.contentType : "";
            if (!contentType.toLowerCase().startsWith("image/")) {
              item.imageIncluded = false;
              item.imageOmittedReason = "Asset is not an image; fetch via url instead";
              continue;
            }
            if (inlineImages.length >= MAX_INLINE_IMAGE_COUNT) {
              item.imageIncluded = false;
              item.imageOmittedReason = `At most ${MAX_INLINE_IMAGE_COUNT} inline images per call; call get_media_asset(assetId) individually or fetch via url`;
              continue;
            }
            const knownSize = typeof item.size === "number" ? item.size : null;
            if (knownSize !== null && knownSize + totalInlineBytes > MAX_INLINE_IMAGE_BYTES) {
              item.imageIncluded = false;
              item.imageOmittedReason = "Image exceeds 2.5MB inline limit; fetch directly via url";
              continue;
            }
            try {
              const binary = await media.readOwned(userId, assetId);
              if (!binary || !binary.contentType.toLowerCase().startsWith("image/")) {
                item.imageIncluded = false;
                item.imageOmittedReason = "Image bytes unavailable; fetch directly via url";
                continue;
              }
              if (binary.bytes.byteLength + totalInlineBytes > MAX_INLINE_IMAGE_BYTES) {
                item.imageIncluded = false;
                item.imageOmittedReason = "Image exceeds 2.5MB inline limit; fetch directly via url";
                continue;
              }
              totalInlineBytes += binary.bytes.byteLength;
              inlineImages.push({
                assetId,
                mimeType: binary.contentType,
                dataBase64: bytesToBase64(binary.bytes),
                byteLength: binary.bytes.byteLength,
              });
              item.imageIncluded = true;
            } catch {
              item.imageIncluded = false;
              item.imageOmittedReason = "Failed to load inline image bytes; fetch directly via url";
            }
          }
        }

        if (singleId) {
          return jsonResponse({
            asset: assets[0],
            ...(inlineImages.length > 0 ? { inlineImages } : {}),
          });
        }
        return jsonResponse({
          assets,
          ...(missingAssetIds.length > 0 ? { missingAssetIds } : {}),
          ...(inlineImages.length > 0 ? { inlineImages } : {}),
        });
      }

      default:
        return apiError(400, "不支持的工作区 MCP 操作");
    }
  } catch (error) {
    if (error instanceof AgentConversationAccessError) return apiError(error.status, error.message);
    console.error("agent.mcp-workspace.failed", {
      operation: body.operation,
      reason: error instanceof Error ? error.message.slice(0, 120) : "unknown",
    });
    return apiError(503, "智能体工作区服务暂不可用");
  }
}
