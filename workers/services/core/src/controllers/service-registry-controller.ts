import { adminSuccess, apiError } from "@dinqor/worker-runtime";
import type { ServiceRegistryService } from "../services/service-registry-service.js";
import { readJsonPayload } from "./internal-cluster-controller.js";

export async function handleServiceRegistryRequest(request: Request, service: ServiceRegistryService,
  authorize: () => Promise<number | Response>): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname === "/internal/admin/services/auto-register") {
    if (request.method !== "POST") return apiError(405, "请求方法不支持");
    const body = await readJsonPayload(request, 32768);
    if (body instanceof Response) return body;
    const entries = Array.isArray(body.entries)
      ? body.entries.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
      : [];
    const operator = typeof body.operator === "number" && Number.isSafeInteger(body.operator) ? body.operator : 0;
    return adminSuccess(await service.autoRegister(entries, operator));
  }
  const match = url.pathname.match(/^\/api\/admin\/services\/registry(?:\/([a-f0-9-]{36})(\/history)?)?$/);
  if (!match) return null;
  const actor = await authorize();
  if (actor instanceof Response) return actor;
  const [, id, history] = match;
  if (request.method === "GET") {
    if (!id) return adminSuccess(await service.list());
    if (history) {
      const rows = await service.history(id);
      return rows ? adminSuccess({ records: rows }) : apiError(404, "服务登记不存在");
    }
  }
  if ((!id && request.method === "POST") || (id && !history && ["PUT", "DELETE"].includes(request.method))) {
    const body = await readJsonPayload(request, 8192);
    if (body instanceof Response) return body;
    const result = request.method === "DELETE" ? await service.remove(id!, Number(body.revision), actor) : await service.save(body, actor, id);
    if (result === "invalid") return apiError(400, "服务参数无效；健康地址须使用允许域名内的 HTTPS 地址，周期 60–3600 秒，失败阈值 1–10 次");
    if (result === "missing") return apiError(404, "服务登记不存在");
    if (result === "conflict") return apiError(409, "服务名称和环境重复、登记数已达上限，或记录已更新，请刷新后重试");
    return adminSuccess(result);
  }
  return apiError(405, "请求方法不支持");
}
