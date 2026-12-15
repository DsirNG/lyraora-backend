import {adminSuccess,apiError,projectedAdmin} from "@dinqor/worker-runtime";
import type {DomainProviderService} from "../services/domain-provider-service.js";
import {DomainError} from "../services/domain-service.js";
export async function handleDomainProviderRequest(request: Request,service: DomainProviderService): Promise<Response|null> {
  const match = new URL(request.url).pathname.match(/^\/api\/admin\/domain-providers(?:\/([a-f0-9-]{36})(\/password)?)?$/);
  if (!match) return null;
  const actor = projectedAdmin(request);
  if (actor instanceof Response) return actor;
  const [,id,password] = match;
  try {
    let response: Response;
    if (password && request.method === "POST") response = adminSuccess(await service.reveal(id,actor));
    else if (!id && request.method === "GET") response = adminSuccess(await service.list());
    else if (!password && ((!id && request.method === "POST") || (id && ["PUT","DELETE"].includes(request.method)))) {
      const raw = await request.text();
      if (new TextEncoder().encode(raw).length > 16384) return apiError(413,"请求内容过大");
      let body: unknown;
      try {body = JSON.parse(raw);} catch {return apiError(400,"请求格式不正确");}
      if (!body || typeof body !== "object" || Array.isArray(body)) return apiError(400,"请求格式不正确");
      const value = body as Record<string,unknown>;
      response = adminSuccess(request.method === "DELETE" ? await service.remove(id,value.revision) : await service.save(id,value));
    } else return apiError(405,"请求方法不支持");
    response.headers.set("Cache-Control","no-store");
    response.headers.set("Pragma","no-cache");
    return response;
  } catch(error) {
    return error instanceof DomainError ? apiError(error.status,error.message) : apiError(503,"域名商管理暂不可用");
  }
}
