import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import type { AdminOperationsService } from "../services/admin-operations-service.js";
import type { IdentityUser } from "../interfaces/identity-repository.js";
import type { OperationsQuery } from "../interfaces/admin-operations-repository.js";
const success = (data: unknown) => {
  const response = jsonResponse({ code: 200, message: "success", data });
  response.headers.set("cache-control", "no-store");
  return response;
};
export function operationsQuery(
  url: URL,
  now = new Date(),
): OperationsQuery | Response {
  const days = Number(url.searchParams.get("days") ?? 30),
    page = Number(url.searchParams.get("page") ?? 1),
    size = Number(url.searchParams.get("size") ?? 20);
  const rawUser = url.searchParams.get("userId"),
    userId = rawUser === null ? null : Number(rawUser);
  if (
    ![1, 7, 30, 90].includes(days) ||
    !Number.isSafeInteger(page) ||
    page < 1 ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > 100 ||
    !Number.isSafeInteger((page - 1) * size) ||
    (userId !== null && (!Number.isSafeInteger(userId) || userId < 1))
  )
    return apiError(400, "分页参数超出范围");
  const end = new Date(now);
  end.setUTCHours(0, 0, 0, 0);
  end.setUTCDate(end.getUTCDate() + 1);
  return {
    days,
    page,
    size,
    userId,
    start: new Date(end.getTime() - days * 86400000).toISOString(),
    end: end.toISOString(),
  };
}
async function body(
  request: Request,
): Promise<Record<string, unknown> | Response> {
  if (!request.body) return apiError(400, "请求内容格式不正确");
  const reader = request.body.getReader();
  let length = 0,
    text = "";
  const decoder = new TextDecoder();
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > 4096) return apiError(413, "请求内容过大");
      text += decoder.decode(chunk.value, { stream: true });
    }
    const value: unknown = JSON.parse(text + decoder.decode());
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : apiError(400, "请求内容格式不正确");
  } catch {
    return apiError(400, "请求内容格式不正确");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function handleAdminOperationsRequest(
  request: Request,
  service: AdminOperationsService,
  resolve: (request: Request) => Promise<IdentityUser | Response>,
): Promise<Response | null> {
  const url = new URL(request.url),
    path = url.pathname;
  const overview =
    path === "/api/admin/operations/overview" && request.method === "GET";
  const ledger =
    path === "/api/admin/operations/ledger" && request.method === "GET";
  const match = path.match(
    /^\/api\/admin\/users\/(\d+)\/(overview|points-grants|points-deductions|subscription-grants)$/,
  );
  if (
    !overview &&
    !ledger &&
    !(
      match &&
      ((match[2] === "overview" && request.method === "GET") ||
        (["points-grants", "points-deductions", "subscription-grants"].includes(match[2]) &&
          request.method === "POST"))
    )
  )
    return null;
  const admin = await resolve(request);
  if (admin instanceof Response) return admin;
  if (admin.role !== "ADMIN") return apiError(403, "无权访问");
  try {
    if (overview || ledger) {
      const query = operationsQuery(url);
      if (query instanceof Response) return query;
      return success({
        ...(await (overview ? service.overview(query) : service.ledger(query))),
        start: query.start,
        end: query.end,
        days: query.days,
        timezone: "UTC",
        generatedAt: new Date().toISOString(),
      });
    }
    const id = Number(match![1]);
    if (!Number.isSafeInteger(id) || id < 1)
      return apiError(400, "用户 ID 格式不正确");
    if (match![2] === "overview") {
      const user = await service.user(id);
      return user ? success(user) : apiError(404, "用户不存在");
    }
    const input = await body(request);
    if (input instanceof Response) return input;
    if (match![2] === "subscription-grants") {
      if (
        (input.tier !== "PLUS" && input.tier !== "PRO" && input.tier !== "ULTRA") ||
        typeof input.durationDays !== "number" ||
        !Number.isSafeInteger(input.durationDays) ||
        input.durationDays < 1 ||
        input.durationDays > 3660 ||
        typeof input.requestId !== "string" ||
        !/^[a-zA-Z0-9_-]{16,80}$/.test(input.requestId) ||
        typeof input.reason !== "string" ||
        !input.reason.trim() ||
        input.reason.trim().length > 200
      ) {
        return apiError(400, "请求内容格式不正确");
      }
      const result = await service.grantSubscription(
        admin.id,
        id,
        input.tier,
        input.durationDays,
        input.requestId,
        input.reason.trim(),
      );
      if (result === "missing") return apiError(404, "用户不存在");
      if (result === "conflict") return apiError(409, "请求内容与原请求不一致");
      return success(await service.user(id));
    }
    if (
      typeof input.amountMilli !== "number" ||
      !Number.isSafeInteger(input.amountMilli) ||
      input.amountMilli < 1 ||
      input.amountMilli > 1000000000 ||
      typeof input.requestId !== "string" ||
      !/^[a-zA-Z0-9_-]{16,80}$/.test(input.requestId) ||
      typeof input.reason !== "string" ||
      !input.reason.trim() ||
      input.reason.trim().length > 200
    )
      return apiError(400, "请求内容格式不正确");
    const result = await service.grant(
      admin.id,
      id,
      input.amountMilli,
      input.requestId,
      input.reason.trim(),
      match![2] === "points-deductions" ? "deduct" : "grant",
    );
    if (result === "missing") return apiError(404, "用户不存在");
    if (result === "conflict") return apiError(409, "请求内容与原请求不一致");
    if (result === "insufficient") return apiError(409, "可用积分不足，未执行扣除");
    return success(await service.user(id));
  } catch {
    return apiError(503, "管理数据暂不可用，请检查服务及数据库迁移");
  }
}
