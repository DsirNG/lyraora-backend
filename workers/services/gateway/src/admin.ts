import { apiError, type WorkerExecutionContextLike } from "@dinqor/worker-runtime";
import gateway from "./index.js";
import type { GatewayClusterEnv } from "./cluster-control.js";

/** Management traffic reuses the Gateway authentication, rate limits and service contracts. */
export default {
  async fetch(request: Request, env: GatewayClusterEnv & { ADMIN_SITE_ORIGIN?: string }, ctx?: WorkerExecutionContextLike) {
    const path = new URL(request.url).pathname;
    const isAdminUpload = path === "/api/upload" && request.method === "POST";
    if (!isAdminUpload && !path.startsWith("/api/admin/") && !path.startsWith("/api/auth/") && path !== "/healthz" && path !== "/readyz") {
      return apiError(404, "Route not found");
    }
    const origin = env.ADMIN_SITE_ORIGIN;
    if (!origin || !URL.canParse(origin) || new URL(origin).origin !== origin || !origin.startsWith("https://")) {
      return apiError(503, "Admin origin is unavailable");
    }
    return gateway.fetch(request, { ...env, ADMIN_GATEWAY_ORIGIN: origin }, ctx);
  },
};
