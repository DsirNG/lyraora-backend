import { apiError } from "@dinqor/worker-runtime";

/** GET is not inherently safe: plugin callbacks and stream subscriptions can mutate state. */
export function isCutoverHistoryRead(request: Request, path: string): boolean {
  return request.method === "GET" && !request.headers.has("upgrade") &&
    (path === "/api/agent/projects" || /^\/api\/agent\/conversations(?:\/[1-9]\d*(?:\/messages)?)?$/.test(path));
}

export function cutoverUnavailable(): Response {
  const response = apiError(503, "该服务当前处于维护模式，请稍后再试");
  response.headers.set("cache-control", "no-store");
  response.headers.set("retry-after", "60");
  return response;
}
