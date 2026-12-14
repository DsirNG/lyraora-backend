import { seedTransfer, type Transfer } from "@dinqor/worker-runtime/control-transfer";
import { apiError, projectedAdmin, verifyServiceRequestToken } from "@dinqor/worker-runtime";
import { handleControlPlaneSettings, isControlPlanePath, type RuntimeSettingsEnvironment } from "@dinqor/worker-runtime/settings";

/** Only Core calls this contract. Browser authentication remains at Core. */
export default {
  async fetch(request: Request, env: RuntimeSettingsEnvironment & { CONFIG_SEED_UNTIL?: string }): Promise<Response> {
    const url = new URL(request.url);
    const prefix = "/internal/v1";
    const seed = url.pathname === prefix + "/seed" && request.method === "POST" && Date.now() < Number(env.CONFIG_SEED_UNTIL);
    if (!seed && (!url.pathname.startsWith(prefix + "/") || !isControlPlanePath(url.pathname.slice(prefix.length)))) {
      return apiError(404, "Route not found");
    }
    if (!env.INTERNAL_SERVICE_TOKEN || !env.RUNTIME_SETTINGS_ENCRYPTION_KEY || !env.DB) {
      return apiError(503, "Runtime settings are unavailable");
    }
    const trusted = await verifyServiceRequestToken(request.headers.get("x-dinqor-service-token"), "config-center", {
      INTERNAL_SERVICE_TOKEN: env.INTERNAL_SERVICE_TOKEN, INTERNAL_SERVICE_TOKEN_NEXT: env.INTERNAL_SERVICE_TOKEN_NEXT,
    });
    if (!trusted) return apiError(401, "Service authentication required");
    if (seed) {
      try {
        const result = await seedTransfer(env, await request.json() as Transfer);
        await env.DB.prepare(`INSERT OR REPLACE INTO control_transfer_receipt(id,shared_revision,gateway_revision,audit_count,verified_at) VALUES(1,?,?,?,?)`)
          .bind(result.revisions[0],result.revisions[1],result.auditCount,Date.now()).run();
        return Response.json(result);
      } catch {
        return apiError(409, "Configuration transfer was not verified");
      }
    }
    if (env.CONFIG_SEED_UNTIL && request.method !== "GET") return apiError(503, "Configuration writes are paused");
    url.pathname = url.pathname.slice(prefix.length);
    const input = new Request(url, request);
    return await handleControlPlaneSettings(input, env, async () => projectedAdmin(input), false)
      ?? apiError(404, "Route not found");
  },
};
