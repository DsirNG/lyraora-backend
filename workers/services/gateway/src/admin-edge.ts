import { apiError } from "@dinqor/worker-runtime";

interface AdminEdgeEnv {
  ADMIN_INGRESS: { fetch(request: Request): Promise<Response> };
}

/** No identity or cluster credentials are stored at the public management edge. */
export default {
  async fetch(request: Request, env: AdminEdgeEnv) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith("/api/admin/") && !path.startsWith("/api/auth/") && path !== "/healthz" && path !== "/readyz") {
      return apiError(404, "Route not found");
    }
    try {
      return await env.ADMIN_INGRESS.fetch(request);
    } catch {
      return apiError(503, "Admin service unavailable");
    }
  },
};
