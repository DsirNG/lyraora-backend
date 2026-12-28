import { adminSuccess, apiError, jsonResponse } from "@dinqor/worker-runtime";
import { QuickLinksError, type QuickLinksService } from "../services/quick-links-service.js";
import { readJsonPayload } from "./internal-cluster-controller.js";

function noStoreSuccess(data: unknown): Response {
  const response = jsonResponse({ code: 200, message: "success", data });
  response.headers.set("cache-control", "no-store");
  return response;
}

export async function handleQuickLinksRequest(
  request: Request,
  service: QuickLinksService,
  authorizeAdmin: () => Promise<number | Response>,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname === "/api/quick-links") {
    if (request.method !== "GET") return apiError(405, "请求方法不支持");
    return noStoreSuccess(await service.listPublic());
  }

  const adminMatch = url.pathname.match(/^\/api\/admin\/quick-links(?:\/([a-zA-Z0-9_-]{1,64}))?$/);
  if (!adminMatch) return null;

  const actor = await authorizeAdmin();
  if (actor instanceof Response) return actor;
  const [, id] = adminMatch;

  try {
    if (!id) {
      if (request.method === "GET") {
        return adminSuccess(await service.listAll());
      }
      if (request.method === "POST") {
        const body = await readJsonPayload(request, 8192);
        if (body instanceof Response) return body;
        return adminSuccess(await service.create(body, actor));
      }
      return apiError(405, "请求方法不支持");
    }

    if (request.method === "PUT") {
      const body = await readJsonPayload(request, 8192);
      if (body instanceof Response) return body;
      return adminSuccess(await service.update(id, body, actor));
    }
    if (request.method === "DELETE") {
      return adminSuccess(await service.remove(id));
    }
    return apiError(405, "请求方法不支持");
  } catch (error) {
    if (error instanceof QuickLinksError) {
      return apiError(error.status, error.message);
    }
    throw error;
  }
}
