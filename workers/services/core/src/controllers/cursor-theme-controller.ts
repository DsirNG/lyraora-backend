import { adminSuccess, apiError, jsonResponse } from "@dinqor/worker-runtime";
import type { CursorViewer } from "../interfaces/cursor-themes.js";
import { CursorThemeError, type CursorThemeService } from "../services/cursor-theme-service.js";
import { readJsonPayload } from "./internal-cluster-controller.js";

export interface CursorThemeRequestDeps {
  authorizeAdmin: () => Promise<number | Response>;
  resolveOptionalViewer: () => Promise<CursorViewer | null>;
  streamPackage: (packageUrl: string) => Promise<Response>;
}

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export async function handleCursorThemeRequest(
  request: Request,
  service: CursorThemeService,
  authorizeAdminOrDeps: (() => Promise<number | Response>) | CursorThemeRequestDeps,
): Promise<Response | null> {
  const deps: CursorThemeRequestDeps = typeof authorizeAdminOrDeps === "function"
    ? {
        authorizeAdmin: authorizeAdminOrDeps,
        resolveOptionalViewer: async () => null,
        streamPackage: async () => apiError(503, "资源下载服务尚未配置"),
      }
    : authorizeAdminOrDeps;

  const path = new URL(request.url).pathname;
  const parts = path.split("/");
  const admin = parts[2] === "admin";
  const root = admin ? "/api/admin/cursor-themes" : "/api/cursor-themes";
  if (path !== root && !path.startsWith(root + "/")) return null;
  const tail = path === root ? "" : path.slice(root.length + 1);
  const segs = tail ? tail.split("/") : [];
  const id = segs[0];
  const sub = segs[1];
  if (segs.length > 2 || (id !== undefined && !ID_RE.test(id))) return apiError(404, "光标主题不存在");
  if (sub !== undefined && !((!admin && (sub === "claim" || sub === "purchase" || sub === "download")) || (admin && sub === "download"))) {
    return apiError(404, "光标主题接口不存在");
  }

  const actor = admin ? await deps.authorizeAdmin() : 0;
  if (actor instanceof Response) return actor;

  try {
    if (request.method === "GET" && sub === "download" && id) {
      const viewer = admin ? null : await deps.resolveOptionalViewer();
      const theme = await service.authorizeDownload(id, viewer, admin);
      return await deps.streamPackage(theme.packageUrl);
    }
    if (!admin && request.method === "POST" && id && sub === "claim") {
      const viewer = await deps.resolveOptionalViewer();
      const data = await service.claim(id, viewer);
      return jsonResponse({ code: 200, message: "success", data });
    }
    if (!admin && request.method === "POST" && id && sub === "purchase") {
      const viewer = await deps.resolveOptionalViewer();
      const data = await service.purchase(id, viewer);
      return jsonResponse({ code: 200, message: "success", data });
    }
    if (request.method === "GET" && !sub && (!admin || !id)) {
      const viewer = admin ? null : await deps.resolveOptionalViewer();
      const data = id ? await service.detail(id, viewer) : await service.list(admin, viewer);
      const response = jsonResponse({ code: 200, message: "success", data });
      response.headers.set("cache-control", "no-store");
      return response;
    }
    if (admin && !sub && ((request.method === "POST" && !id) || (request.method === "PUT" && id))) {
      const body = await readJsonPayload(request, 32768);
      if (body instanceof Response) return body;
      return adminSuccess(await service.save(body, actor, id));
    }
    return apiError(405, "请求方法不支持");
  } catch (error) {
    if (error instanceof CursorThemeError) return apiError(error.status, error.message);
    throw error;
  }
}
