import { readTransfer } from "@dinqor/worker-runtime/control-transfer";
import { apiError } from "@dinqor/worker-runtime";
import { handleControlPlaneSettings, isControlPlanePath, type RuntimeSettingsEnvironment } from "@dinqor/worker-runtime/settings";

export interface ConfigCenterConnection {
  CONFIG_CENTER_MODE?: string;
  CONFIG_SEED_UNTIL?: string;
  CONFIG_CENTER_URL?: string;
  CONFIG_CENTER_TOKEN?: string;
}

/** A configured remote owner is authoritative. Never fork settings into Core during an outage. */
export async function routeControlPlane(request: Request, env: RuntimeSettingsEnvironment & ConfigCenterConnection,
  authorize: () => Promise<number | Response>): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!isControlPlanePath(path)) return null;
  if (env.CONFIG_CENTER_MODE === "seed" || env.CONFIG_CENTER_MODE === "readonly") {
    if (request.method !== "GET") return apiError(503, "Configuration writes are paused");
    if (env.CONFIG_CENTER_MODE === "seed") return handleControlPlaneSettings(request, env, authorize);
  }
  if (!env.CONFIG_CENTER_MODE && !env.CONFIG_CENTER_URL && !env.CONFIG_CENTER_TOKEN) return handleControlPlaneSettings(request, env, authorize);
  if (env.CONFIG_CENTER_MODE && !["remote", "readonly"].includes(env.CONFIG_CENTER_MODE)) return apiError(503, "Invalid configuration mode");
  const unavailable = () => apiError(503, "Runtime settings are unavailable");
  if (!env.CONFIG_CENTER_URL || !env.CONFIG_CENTER_TOKEN) return unavailable();
  const headers = new Headers({ "content-type": "application/json", "x-dinqor-service-token": env.CONFIG_CENTER_TOKEN });
  if (path.startsWith("/api/")) {
    const operator = await authorize();
    if (operator instanceof Response) return operator;
    headers.set("x-user-id", String(operator));
    headers.set("x-user-role", "ADMIN");
  }
  try {
    const target = new URL(env.CONFIG_CENTER_URL);
    if (target.protocol !== "https:" || target.href !== target.origin + "/") return unavailable();
    target.pathname = "/internal/v1" + path;
    const outbound = new Request(target, request);
    const response = await fetch(outbound, { headers, redirect: "manual", signal: AbortSignal.timeout(5000) });
    if (response.status >= 300 && response.status < 400 || !response.headers.get("content-type")?.includes("application/json")) {
      await response.body?.cancel();
      return unavailable();
    }
    return new Response(response.body, { status: response.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  } catch {
    console.warn("core.control-plane.unavailable");
    return unavailable();
  }
}

/** A bounded scheduled transfer keeps configuration plaintext out of operator tools and logs. */
export async function seedConfigCenter(env: RuntimeSettingsEnvironment & ConfigCenterConnection) {
  if (env.CONFIG_CENTER_MODE !== "seed" || !(Date.now() < Number(env.CONFIG_SEED_UNTIL))) return;
  if (!env.CONFIG_CENTER_TOKEN || !env.CONFIG_CENTER_URL) throw Error("Missing configuration destination");
  const target = new URL(env.CONFIG_CENTER_URL);
  if (target.protocol !== "https:" || target.origin !== env.CONFIG_CENTER_URL) throw Error("Invalid configuration destination");
  target.pathname = "/internal/v1/seed";
  const transfer = await readTransfer(env).catch(error => {
    const known = ["Invalid audit chain", "Invalid transfer", "Invalid snapshot", "Unknown setting", "Runtime settings could not be decrypted"];
    console.warn("core.transfer.source", known.includes(error?.message) ? error.message : "read-failed");
    throw Error("Configuration source unavailable");
  });
  const response = await fetch(target.href, {method:"POST", redirect:"manual", signal:AbortSignal.timeout(10000),
    headers:{"content-type":"application/json", "x-dinqor-service-token":env.CONFIG_CENTER_TOKEN}, body:JSON.stringify(transfer)}).catch(() => {
    console.warn("core.transfer.transport");
    throw Error("Configuration destination unavailable");
  });
  if (!response.ok) console.warn("core.transfer.destination", response.status);
  if (!response.ok || (await response.json() as {verified?:boolean}).verified !== true) throw Error("Configuration transfer not verified");
}
