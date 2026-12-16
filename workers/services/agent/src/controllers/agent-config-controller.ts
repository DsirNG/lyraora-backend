import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import {
  AgentConfigService,
  MiniappChatDisabledByAdminError,
} from "../services/agent-config-service.js";
import { isValidApprovalMode } from "../services/agent-approval-policy.js";

type UserResolver = () => Promise<number | Response>;

function withNoStore(response: Response): Response {
  response.headers.set("cache-control", "no-store");
  return response;
}

/** Exposes non-sensitive Agent feature flags and authenticated per-user preferences. */
export async function handleAgentConfigRequest(
  request: Request,
  service: AgentConfigService,
  resolveUser: UserResolver,
): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (pathname === "/api/agent/config") {
    if (request.method !== "GET") {
      return withNoStore(apiError(405, "请求方法不支持"));
    }
    let userId: number | null = null;
    if (request.headers.get("authorization")?.startsWith("Bearer ")) {
      // Optional identity: expired or invalid tokens degrade to unauthenticated defaults instead of 401.
      const resolved = await resolveUser();
      if (typeof resolved === "number") userId = resolved;
    }
    const data = await service.getConfig(userId);
    return withNoStore(jsonResponse({ code: 200, message: "success", data }));
  }

  if (pathname === "/api/agent/config/preferences") {
    if (request.method !== "PUT") {
      return withNoStore(apiError(405, "请求方法不支持"));
    }
    const userId = await resolveUser();
    if (userId instanceof Response) return withNoStore(userId);

    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return withNoStore(apiError(400, "请求体必须是合法 JSON"));
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return withNoStore(apiError(400, "请求体必须是合法 JSON"));
    }
    const body = payload as { miniappChatEnabled?: unknown; approvalMode?: unknown };
    const hasMiniapp = body.miniappChatEnabled !== undefined;
    const hasApproval = body.approvalMode !== undefined;
    if (!hasMiniapp && !hasApproval) {
      return withNoStore(apiError(400, "miniappChatEnabled 必须为布尔值"));
    }
    if (hasMiniapp && typeof body.miniappChatEnabled !== "boolean") {
      return withNoStore(apiError(400, "miniappChatEnabled 必须为布尔值"));
    }
    if (hasApproval && !isValidApprovalMode(body.approvalMode)) {
      return withNoStore(apiError(400, "approvalMode 须为 ask、smart 或 full_access"));
    }
    try {
      let data = hasMiniapp
        ? await service.updateMiniappChatPreference(userId, body.miniappChatEnabled as boolean)
        : await service.getConfig(userId);
      if (hasApproval && isValidApprovalMode(body.approvalMode)) {
        data = await service.updateApprovalModePreference(userId, body.approvalMode);
      }
      return withNoStore(jsonResponse({ code: 200, message: "success", data }));
    } catch (error) {
      if (error instanceof MiniappChatDisabledByAdminError) {
        return withNoStore(apiError(403, error.message));
      }
      throw error;
    }
  }

  return null;
}
