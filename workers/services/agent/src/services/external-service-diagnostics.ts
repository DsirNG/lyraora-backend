import type { AgentEnvironment } from "../interfaces/agent-environment.js";

interface ProbeSpec {
  name: "storage" | "ppt-renderer" | "document-converter" | "code-sandbox";
  url?: string;
  token?: string;
  database: "SQLite" | "none";
}

function isJsonContentType(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").toLowerCase().includes("application/json");
}

async function fallbackAuthenticatedProbe(
  spec: ProbeSpec,
  base: URL,
  request: typeof fetch,
): Promise<{ status: "ready" | "degraded" | "unavailable"; dbOk: boolean }> {
  const auth = { authorization: `Bearer ${spec.token}` };
  if (spec.name === "storage") {
    const res = await request(new URL("/v1/files/00000000-0000-0000-0000-000000000000", base), {
      method: "GET",
      headers: { ...auth, "x-owner": "1" },
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
    if (res.status === 401 || res.status === 403) return { status: "degraded", dbOk: false };
    if (res.status === 404 && isJsonContentType(res)) {
      const body: unknown = await res.json().catch(() => null);
      if (body && typeof body === "object" && "code" in body && body.code === 404) {
        return { status: "ready", dbOk: true };
      }
    }
    return res.ok ? { status: "ready", dbOk: true } : { status: "unavailable", dbOk: false };
  }

  if (spec.name === "document-converter") {
    const infoRes = await request(new URL("/v1/info", base), {
      method: "GET",
      headers: auth,
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
    if (infoRes.ok && isJsonContentType(infoRes)) {
      return { status: "ready", dbOk: false };
    }
    if (infoRes.status === 401 || infoRes.status === 403) {
      return { status: "degraded", dbOk: false };
    }
    if (infoRes.status !== 404) {
      return { status: "unavailable", dbOk: false };
    }
    const convRes = await request(new URL("/v1/convert", base), {
      method: "POST",
      headers: { ...auth, "x-document-format": "probe", "content-type": "application/octet-stream" },
      body: new Uint8Array(0),
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
    if (convRes.status === 401 || convRes.status === 403) return { status: "degraded", dbOk: false };
    if ((convRes.status === 400 || convRes.status === 429) && isJsonContentType(convRes)) {
      return { status: "ready", dbOk: false };
    }
    return { status: "unavailable", dbOk: false };
  }

  if (spec.name === "code-sandbox") {
    const infoRes = await request(new URL("/v1/sandbox/info", base), {
      method: "GET",
      headers: auth,
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
    if (infoRes.ok && isJsonContentType(infoRes)) return { status: "ready", dbOk: false };
    if (infoRes.status === 401 || infoRes.status === 403) return { status: "degraded", dbOk: false };
    return { status: "unavailable", dbOk: false };
  }

  const renderRes = await request(new URL("/v1/render", base), {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: "{}",
    redirect: "manual",
    signal: AbortSignal.timeout(5_000),
  });
  if (renderRes.status === 401 || renderRes.status === 403) return { status: "degraded", dbOk: false };
  if ((renderRes.status === 400 || renderRes.status === 429) && isJsonContentType(renderRes)) {
    return { status: "ready", dbOk: false };
  }
  return renderRes.ok ? { status: "ready", dbOk: false } : { status: "unavailable", dbOk: false };
}

/** Probes each configured external process via /health with authenticated /v1 fallback when /health is not exposed by reverse proxy. */
export async function probeExternalServices(
  env: AgentEnvironment,
  request: typeof fetch = fetch,
  only?: ProbeSpec["name"],
) {
  const allDefinitions: ProbeSpec[] = [
    { name: "storage", url: env.STORAGE_SERVICE_URL, token: env.STORAGE_SERVICE_TOKEN, database: "SQLite" },
    { name: "ppt-renderer", url: env.PPT_RENDERER_URL, token: env.PPT_RENDERER_TOKEN, database: "none" },
    { name: "document-converter", url: env.DOCUMENT_CONVERTER_URL, token: env.DOCUMENT_CONVERTER_TOKEN, database: "none" },
    { name: "code-sandbox", url: env.CODE_SANDBOX_URL, token: env.CODE_SANDBOX_TOKEN, database: "none" },
  ];
  const definitions = only ? allDefinitions.filter((spec) => spec.name === only) : allDefinitions;
  return Object.fromEntries(await Promise.all(definitions.map(async (spec) => {
    const { name, url, token, database } = spec;
    const checkedAt = new Date().toISOString();
    if (!url || !token) {
      return [name, { status: "unconfigured", latencyMs: null, database: database === "none" ? "none" : "unknown", endpointHost: null, checkedAt }];
    }
    const started = performance.now();
    let endpointHost: string | null = null;
    try {
      const base = new URL(url);
      if (base.protocol !== "https:" && base.hostname !== "localhost" && base.hostname !== "127.0.0.1") {
        throw new Error("HTTPS required");
      }
      endpointHost = base.host;
      const healthRes = await request(new URL("/health", base), {
        headers: { authorization: `Bearer ${token}` },
        redirect: "manual",
        signal: AbortSignal.timeout(4_000),
      });
      if (healthRes.status === 404) {
        const fb = await fallbackAuthenticatedProbe(spec, base, request);
        return [name, {
          status: fb.status,
          latencyMs: Math.round(performance.now() - started),
          database: database === "none" ? "none" : fb.dbOk ? "ok" : "unavailable",
          endpointHost,
          hostMetrics: null,
          checkedAt,
        }];
      }
      const body: unknown = await healthRes.json().catch(() => null);
      const bodyRecord = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : null;
      const ready = healthRes.ok && bodyRecord?.status === "ok";
      const rawMetrics = bodyRecord && typeof bodyRecord.hostMetrics === "object" && bodyRecord.hostMetrics !== null
        ? (bodyRecord.hostMetrics as Record<string, unknown>)
        : null;
      const hostMetrics = rawMetrics
        ? {
            cpuPercent: typeof rawMetrics.cpuPercent === "number" ? rawMetrics.cpuPercent : null,
            cpuCores: typeof rawMetrics.cpuCores === "number" ? rawMetrics.cpuCores : null,
            load1m: typeof rawMetrics.load1m === "number" ? rawMetrics.load1m : null,
            memoryUsedMb: typeof rawMetrics.memoryUsedMb === "number" ? rawMetrics.memoryUsedMb : null,
            memoryTotalMb: typeof rawMetrics.memoryTotalMb === "number" ? rawMetrics.memoryTotalMb : null,
            memoryPercent: typeof rawMetrics.memoryPercent === "number" ? rawMetrics.memoryPercent : null,
            diskUsedGb: typeof rawMetrics.diskUsedGb === "number" ? rawMetrics.diskUsedGb : null,
            diskTotalGb: typeof rawMetrics.diskTotalGb === "number" ? rawMetrics.diskTotalGb : null,
            diskPercent: typeof rawMetrics.diskPercent === "number" ? rawMetrics.diskPercent : null,
          }
        : null;
      return [name, {
        status: ready ? "ready" : "degraded",
        latencyMs: Math.round(performance.now() - started),
        database: database === "none" ? "none" : ready ? "ok" : "unavailable",
        endpointHost,
        hostMetrics,
        checkedAt,
      }];
    } catch {
      return [name, {
        status: "unavailable",
        latencyMs: Math.round(performance.now() - started),
        database: database === "none" ? "none" : "unavailable",
        endpointHost,
        checkedAt,
      }];
    }
  })));
}
