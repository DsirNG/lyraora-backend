import { apiError, adminSuccess, projectedAdmin } from "@dinqor/worker-runtime";
import type { DiagnosticSection } from "../interfaces/admin-conversation-repository.js";
import type { AdminConversationService } from "../services/admin-conversation-service.js";

export async function handleAdminConversationRequest(request: Request, service: AdminConversationService): Promise<Response | null> {
  const url = new URL(request.url);
  const collection = url.pathname === "/api/admin/agent-conversations";
  const match = url.pathname.match(/^\/api\/admin\/agent-conversations\/([^/]+)$/);
  if (!collection && !match) return null;
  const admin = projectedAdmin(request);
  if (admin instanceof Response) return admin;
  if (request.method !== "GET") return apiError(405, "仅支持只读查询");
  const integer = (raw: string | null, fallback: number) => raw === null ? fallback : /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (collection) {
    const page = integer(url.searchParams.get("page"), 1);
    const size = integer(url.searchParams.get("size"), 25);
    const userId = url.searchParams.has("userId") ? integer(url.searchParams.get("userId"), 0) : null;
    const keyword = (url.searchParams.get("keyword") ?? "").trim();
    const status = url.searchParams.get("status") || null;
    if (![page, size, ...(userId === null ? [] : [userId])].every(Number.isSafeInteger)
      || page < 1 || page > 10000 || size < 1 || size > 50 || (userId !== null && userId < 1)
      || keyword.length > 100 || (status !== null && !["ready", "running", "awaiting_approval", "failed"].includes(status))) {
      return apiError(400, "对话列表查询参数无效");
    }
    try {
      const result = await service.list({ userId, keyword, status, page, size });
      console.info(JSON.stringify({ event: "admin_conversation_list", adminId: admin, userId, status, page, size }));
      return adminSuccess(result);
    } catch {
      console.warn(JSON.stringify({ event: "admin_conversation_list_unavailable", adminId: admin }));
      return apiError(503, "对话列表暂不可用");
    }
  }
  const id = integer(match![1], 0);
  const afterId = integer(url.searchParams.get("afterId"), 0);
  const untilId = url.searchParams.has("untilId") ? integer(url.searchParams.get("untilId"), 0) : null;
  const pageOnly = url.searchParams.get("pageOnly") === "1";
  const limit = integer(url.searchParams.get("limit"), 25);
  const section = url.searchParams.get("section") ?? "messages";
  if (![id, afterId, limit, ...(untilId === null ? [] : [untilId])].every(Number.isSafeInteger)
    || (pageOnly && untilId === null) || id < 1 || afterId < 0 || (untilId !== null && untilId < 0) || limit < 1 || limit > 50
    || !["messages", "invocations", "events"].includes(section)) return apiError(400, "诊断查询参数无效");
  try {
    const result = await service.inspect(id, { section: section as DiagnosticSection, afterId, untilId, limit, pageOnly });
    console.info(JSON.stringify({ event: "admin_conversation_inspect", adminId: admin, conversationId: id, section, afterId, found: !!result }));
    return result ? adminSuccess(result) : apiError(404, "对话不存在");
  } catch {
    return apiError(503, "对话诊断暂不可用");
  }
}
