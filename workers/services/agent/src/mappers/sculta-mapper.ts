import type { WorkerServiceBinding } from "@dinqor/worker-runtime";
import type { AgentEnvironment } from "../interfaces/agent-environment.js";

export function scultaBinding(env: Pick<AgentEnvironment, "SCULTA_SERVICE" | "SCULTA_SERVICE_URL" | "SCULTA_SERVICE_TOKEN">,
  send: typeof fetch = fetch): WorkerServiceBinding | undefined {
  const { SCULTA_SERVICE_URL: origin, SCULTA_SERVICE_TOKEN: token } = env;
  if (!origin) return env.SCULTA_SERVICE;
  if (!token || !/^https:\/\/[a-z0-9.-]+$/i.test(origin)) return;
  return {
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path !== "/glb" && path !== "/stl") throw new Error("Invalid Sculta format");
      const controller = new AbortController();
      const abort = () => controller.abort();
      const timer = setTimeout(abort, 15000);
      request.signal.addEventListener("abort", abort);
      try {
        if (request.signal.aborted) abort();
        const response = await send(origin + "/v1" + path, {
          method: "POST", redirect: "manual", signal: controller.signal,
          headers: { "content-type": "application/json", "x-dinqor-service-token": token },
          body: await request.text(),
        });
        if (!response.ok && response.status !== 422 && response.status !== 413) throw new Error("Sculta service unavailable");
        if (!response.ok) return new Response(null, {status: response.status});
        const type = path === "/glb" ? "model/gltf-binary" : "model/stl";
        if (response.headers.get("content-type") !== type) throw new Error("Invalid Sculta response");
        return new Response(await response.arrayBuffer(), {headers: {
          "content-type": type, "cache-control": "private, no-store", "x-content-type-options": "nosniff",
        }});
      } finally {
        clearTimeout(timer);
        request.signal.removeEventListener("abort", abort);
      }
    },
  };
}
