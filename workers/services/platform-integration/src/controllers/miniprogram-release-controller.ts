import {
  adminObject,
  adminSuccess,
  apiError,
  projectedAdmin,
} from "@dinqor/worker-runtime";
import {
  MiniprogramReleaseError,
  type MiniprogramReleaseService,
} from "../services/miniprogram-release-service.js";

const MAX_SETTINGS_BODY_BYTES = 320_000;

function bearerToken(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

async function optionalJsonObject(request: Request): Promise<Record<string, unknown> | Response> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return apiError(400, "请求体必须是 JSON 对象");
    }
    return parsed as Record<string, unknown>;
  } catch {
    return apiError(400, "请求 JSON 无效");
  }
}

export async function handleMiniprogramReleaseRequest(
  request: Request,
  service: MiniprogramReleaseService,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;

  // Token-authenticated GitHub Actions worker callbacks (excluded from Lyraora user JWT).
  const callbackMatch = /^\/api\/miniprogram-release\/jobs\/([a-zA-Z0-9-]{8,64})\/(claim|complete)$/.exec(
    path,
  );
  if (callbackMatch && request.method === "POST") {
    const [, jobId, action] = callbackMatch;
    const body = await optionalJsonObject(request);
    if (body instanceof Response) return body;
    try {
      const token = bearerToken(request);
      if (action === "claim") {
        return adminSuccess(await service.claimJob(jobId, token, body));
      }
      return adminSuccess(await service.completeJob(jobId, token, body));
    } catch (error) {
      return error instanceof MiniprogramReleaseError
        ? apiError(error.status, error.message)
        : apiError(503, "小程序发布服务暂不可用");
    }
  }

  const isSettings =
    path === "/api/admin/miniprogram-release/settings" &&
    (request.method === "GET" || request.method === "PUT");
  const isJobs =
    path === "/api/admin/miniprogram-release/jobs" &&
    (request.method === "GET" || request.method === "POST");
  if (!isSettings && !isJobs) return null;

  const admin = projectedAdmin(request);
  if (admin instanceof Response) return admin;

  try {
    if (isSettings) {
      if (request.method === "GET") {
        return adminSuccess(await service.getSettings());
      }
      const body = await adminObject(request, MAX_SETTINGS_BODY_BYTES);
      if (body instanceof Response) return body;
      return adminSuccess(await service.saveSettings(body, admin));
    }
    if (request.method === "GET") {
      const page = Number(url.searchParams.get("page") ?? 1);
      const size = Number(url.searchParams.get("size") ?? 10);
      return adminSuccess(await service.listJobs(page, size));
    }
    const body = await adminObject(request);
    if (body instanceof Response) return body;
    return adminSuccess(await service.triggerJob(body, admin, url.origin));
  } catch (error) {
    return error instanceof MiniprogramReleaseError
      ? apiError(error.status, error.message)
      : apiError(503, "小程序发布管理暂不可用，请检查数据库迁移");
  }
}
