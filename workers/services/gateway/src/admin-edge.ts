import { apiError, isManagementAuthRoute, type WorkerExecutionContextLike, type WorkerServiceBinding } from "@dinqor/worker-runtime";
import admin from "./admin.js";
import type { GatewayClusterEnv } from "./cluster-control.js";

interface AdminEdgeEnv {
  ADMIN_INGRESS: WorkerServiceBinding;
  ADMIN_AUTH_SERVICE?: WorkerServiceBinding;
  ADMIN_SITE_ORIGIN?: string;
  ADMIN_RATE_LIMITER?: GatewayClusterEnv['GATEWAY_RATE_LIMITER'];
  ADMIN_LOG_URL?: string;
  LOG_WRITER_TOKEN?: string;
}

/** Login uses the local middleware and a narrow private Core capability, not the business Gateway. */
export default {
  async fetch(request: Request, env: AdminEdgeEnv, ctx?: WorkerExecutionContextLike) {
    const path = new URL(request.url).pathname;
    const isAdminUpload = path === "/api/upload" && request.method === "POST";
    if (!isAdminUpload && !path.startsWith("/api/admin/") && !path.startsWith("/api/auth/") && path !== "/healthz" && path !== "/readyz") {
      return apiError(404, "Route not found");
    }
    try {
      const method = request.method === 'OPTIONS' ? request.headers.get('access-control-request-method') ?? '' : request.method;
      if (env.ADMIN_SITE_ORIGIN || env.ADMIN_AUTH_SERVICE) {
        if (isManagementAuthRoute(method, path) || path === '/healthz' || path === '/readyz') {
          if (!env.ADMIN_AUTH_SERVICE || !env.ADMIN_SITE_ORIGIN || !env.ADMIN_RATE_LIMITER)
            return apiError(503, 'Admin authentication unavailable');
          const response = await admin.fetch(request, {
            ADMIN_SITE_ORIGIN: env.ADMIN_SITE_ORIGIN, ADMIN_AUTH_SERVICE: env.ADMIN_AUTH_SERVICE,
            GATEWAY_RATE_LIMITER: env.ADMIN_RATE_LIMITER,
            ADMIN_LOG_URL: env.ADMIN_LOG_URL, LOG_WRITER_TOKEN: env.LOG_WRITER_TOKEN,
          }, ctx);
          response.headers.set('cache-control', 'no-store');
          response.headers.set('x-admin-auth-route', 'private-v1');
          return response;
        }
      }
      return await env.ADMIN_INGRESS.fetch(request);
    } catch {
      return apiError(503, "Admin service unavailable");
    }
  },
};
