import { signClusterServiceToken } from "@dinqor/worker-runtime";
import type { HealthProbe } from "../interfaces/service-registry.js";
import { permittedHealthUrl } from "../services/service-health-policy.js";

export class HttpServiceHealthMapper implements HealthProbe {
  constructor(
    private readonly allowedHosts: string,
    private readonly send: typeof fetch = (input, init) => fetch(input, init),
    private readonly clusterSecret?: string,
  ) {}
  async check(url: string) {
    if (!permittedHealthUrl(url, this.allowedHosts)) return { success: false, latencyMs: 0, httpStatus: null, reason: "target_not_allowed" };
    const parsed = new URL(url);
    const isAgentInternalExternalProbe = parsed.pathname.startsWith("/internal/admin/external-diagnostics/");
    const headers: Record<string, string> = { accept: "application/json" };
    if (isAgentInternalExternalProbe && this.clusterSecret) {
      try {
        headers["x-dinqor-service-token"] = await signClusterServiceToken(this.clusterSecret, "agent");
      } catch {
        // Fall through without token if secret is malformed.
      }
    }
    const start = performance.now();
    const signal = AbortSignal.timeout(isAgentInternalExternalProbe ? 8000 : 5000);
    try {
      const response = await this.send(url, { method: "GET", redirect: "manual", signal, headers });
      await response.body?.cancel().catch(() => {});
      return { success: response.ok, latencyMs: Math.round((performance.now() - start) * 10) / 10,
        httpStatus: response.status, reason: response.ok ? "ok" : response.status >= 300 && response.status < 400 ? "redirect_blocked" : "http_error" };
    } catch {
      return { success: false, latencyMs: Math.round((performance.now() - start) * 10) / 10,
        httpStatus: null, reason: signal.aborted ? "timeout" : "connection_failed" };
    }
  }
}
