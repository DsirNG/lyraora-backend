import { adminSuccess, apiError, projectedAdmin } from "@dinqor/worker-runtime";
import { DomainError, type DomainService } from "../services/domain-service.js";
export async function handleDomainRequest(request: Request, service: DomainService): Promise<Response | null> {
  const pathname = new URL(request.url).pathname;
  const isBatch = pathname === "/api/admin/domains/batch";
  const match = isBatch ? null : pathname.match(/^\/api\/admin\/domains(?:\/([a-f0-9-]{36}))?$/);
  if (!isBatch && !match) return null;
  const admin = projectedAdmin(request);
  if (admin instanceof Response) return admin;
  const id = match?.[1];
  try {
    if (isBatch) {
      if (request.method !== "POST") return apiError(405,"请求方法不支持");
      const raw = await request.text();
      if (new TextEncoder().encode(raw).length>32768) return apiError(413,"请求内容过大");
      let body: unknown;
      try { body = JSON.parse(raw); } catch { return apiError(400,"请求格式不正确"); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return apiError(400,"请求格式不正确");
      return adminSuccess(await service.saveBatch(body as Record<string,unknown>));
    }
    if (!id && request.method === "GET") return adminSuccess(await service.list());
    if ((!id && request.method === "POST") || (id && ["PUT","DELETE"].includes(request.method))) {
      const raw = await request.text();
      if (new TextEncoder().encode(raw).length>16384) return apiError(413,"请求内容过大");
      let body: unknown;
      try { body = JSON.parse(raw); } catch { return apiError(400,"请求格式不正确"); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return apiError(400,"请求格式不正确");
      return adminSuccess(id && request.method === "DELETE"
        ? await service.remove(id,(body as Record<string,unknown>).revision)
        : await service.save(id,body as Record<string,unknown>));
    }
    return apiError(405,"请求方法不支持");
  } catch (error) {
    return error instanceof DomainError ? apiError(error.status,error.message) : apiError(503,"域名管理暂不可用，请检查服务及数据库迁移");
  }
}
