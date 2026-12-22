import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import type { PostLikeService } from "../services/post-like.js";

export async function handlePostLike(request: Request, service: PostLikeService) {
  const match = new URL(request.url).pathname.match(/^\/api\/blog\/posts\/(\d+)\/like$/);
  if (!match || !["GET", "PUT", "DELETE"].includes(request.method)) return null;
  const id = Number(match[1]);
  if (!Number.isSafeInteger(id) || id < 1) return apiError(400, "Invalid article ID");
  const raw = request.headers.get("x-user-id") ?? "";
  const user = /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
  try {
    const data = await service.apply(id, user, request.method);
    if (data === "unauthorized") return apiError(401, "未登录或登录已过期");
    if (!data) return apiError(404, "Article not found");
    const response = jsonResponse({ code: 200, message: "success", data });
    response.headers.set("Cache-Control", "private, no-store");
    return response;
  } catch {
    return apiError(503, "Like service unavailable");
  }
}
