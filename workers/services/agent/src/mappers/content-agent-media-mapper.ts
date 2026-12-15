import type { AgentEnvironment } from "../interfaces/agent-environment.js";
import type { AgentMediaAssetPort } from "../interfaces/agent-media-asset-port.js";
import type { AgentImageAsset, AgentImageMediaPort } from "../interfaces/agent-image-media-port.js";
import { fetchWithServiceBinding } from "@dinqor/worker-runtime";

function internalEndpoint(baseUrl: string | undefined, path: string): URL {
  if (!baseUrl) throw new Error("Content media contract is not configured");
  let endpoint: URL;
  try { endpoint = new URL(path, baseUrl); } catch { throw new Error("Content media contract is not configured"); }
  if (endpoint.protocol !== "https:" && endpoint.hostname !== "localhost" && endpoint.hostname !== "127.0.0.1") {
    throw new Error("Content media contract must use HTTPS");
  }
  return endpoint;
}

/** Cross-account HTTPS mapper for Content-owned media assets. */
export class ContentAgentMediaMapper implements AgentMediaAssetPort, AgentImageMediaPort {
  constructor(
    private readonly env: AgentEnvironment,
    private readonly pause: (milliseconds: number) => Promise<void> =
      (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  ) {}

  async uploadImage(userId: number, originalName: string, contentType: string, bytes: Uint8Array): Promise<{ id: number; url: string }> {
    if (!this.env.CONTENT_AUTOMATION_SERVICE_TOKEN) throw new Error("Content media contract is not configured");
    const body = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(body).set(bytes);
    let response: Response;
    try {
      response = await fetchWithServiceBinding(this.env.CONTENT_AUTOMATION_SERVICE, internalEndpoint(this.env.CONTENT_AUTOMATION_SERVICE_URL,
        "/internal/content/media/upload-image"), {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          "x-dinqor-service-token": this.env.CONTENT_AUTOMATION_SERVICE_TOKEN,
          "x-dinqor-user-id": String(userId),
          "x-dinqor-content-type": contentType,
          "x-dinqor-original-name": encodeURIComponent(originalName),
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(60_000),
      });
    } catch { throw new Error("Content media contract failed"); }
    if (!response.ok) throw new Error("Content media upload failed");
    const result: unknown = await response.json();
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Content media upload returned invalid data");
    const id = (result as Record<string, unknown>).id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw new Error("Content media upload returned invalid data");
    const url = (result as Record<string, unknown>).url;
    if (typeof url !== "string" || !url.startsWith("https://")) throw new Error("Content media upload returned invalid data");
    return { id, url };
  }

  async deleteAsset(userId: number, id: number): Promise<void> {
    if (!this.env.CONTENT_AUTOMATION_SERVICE_TOKEN) throw new Error("Content media contract is not configured");
    let response: Response;
    try {
      response = await fetchWithServiceBinding(this.env.CONTENT_AUTOMATION_SERVICE, internalEndpoint(this.env.CONTENT_AUTOMATION_SERVICE_URL,
        "/internal/content/media/delete-owned"), {
        method: "POST",
        headers: { "content-type": "application/json", "x-dinqor-service-token": this.env.CONTENT_AUTOMATION_SERVICE_TOKEN },
        body: JSON.stringify({ userId, id }),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
    } catch { throw new Error("Content media cleanup failed"); }
    if (!response.ok) throw new Error("Content media cleanup failed");
  }

  async recordGenerated(
    userId: number,
    originalName: string,
    contentType: string,
    bytes: Uint8Array,
    generationMeta: string,
  ): Promise<AgentImageAsset> {
    if (!this.env.CONTENT_AUTOMATION_SERVICE_TOKEN) throw new Error("Content media contract is not configured");
    const idempotencyKey = crypto.randomUUID();
    const now = new Date();
    const idempotencyMonth = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    const maxAttempts = 5;
    const retryBaseDelaysMs = [1200, 2800, 6000, 10_000];
    let response: Response | null = null;
    let lastError = "unknown";
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const body = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(body).set(bytes);
      try {
        response = await fetchWithServiceBinding(this.env.CONTENT_AUTOMATION_SERVICE, internalEndpoint(this.env.CONTENT_AUTOMATION_SERVICE_URL,
          "/internal/content/media/record-generated"), {
          method: "POST",
          headers: {
            "content-type": "application/octet-stream",
            "x-dinqor-service-token": this.env.CONTENT_AUTOMATION_SERVICE_TOKEN,
            "x-dinqor-user-id": String(userId),
            "x-dinqor-content-type": contentType,
            "x-dinqor-original-name": encodeURIComponent(originalName),
            "x-dinqor-generation-meta": encodeURIComponent(generationMeta),
            "x-dinqor-idempotency-key": idempotencyKey,
            "x-dinqor-idempotency-month": idempotencyMonth,
            "x-dinqor-retry-attempt": String(attempt),
          },
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(65_000),
        });
      } catch (err) {
        lastError = err instanceof Error ? err.name : "NetworkError";
        console.warn("agent.image.record-generated.retry", { attempt, maxAttempts, error: lastError, bytes: bytes.byteLength });
        if (attempt < maxAttempts) {
          const base = retryBaseDelaysMs[attempt - 1] ?? 6000;
          const jitter = Math.floor(Math.random() * 800);
          await this.pause(base + jitter);
          continue;
        }
        throw new Error(`Content media contract failed (${lastError})`);
      }
      if (response.ok) break;
      lastError = `HTTP ${response.status}`;
      await response.body?.cancel().catch(() => {});
      console.warn("agent.image.record-generated.failed", { attempt, maxAttempts, status: response.status, bytes: bytes.byteLength });
      if ((response.status === 408 || response.status === 429 || response.status >= 500) && attempt < maxAttempts) {
        const base = retryBaseDelaysMs[attempt - 1] ?? 6000;
        const jitter = Math.floor(Math.random() * 800);
        await this.pause(base + jitter);
        continue;
      }
      throw new Error(`Content media registration failed (${lastError})`);
    }
    if (!response || !response.ok) throw new Error(`Content media registration failed (${lastError})`);
    const value: unknown = await response.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Content media registration returned invalid data");
    const result = value as Record<string, unknown>;
    if (typeof result.id !== "number" || !Number.isSafeInteger(result.id) || result.id < 1
      || typeof result.url !== "string" || typeof result.contentType !== "string") {
      throw new Error("Content media registration returned invalid data");
    }
    return {
      id: result.id, url: result.url,
      ...(typeof result.publicUrl === "string" && result.publicUrl ? { publicUrl: result.publicUrl } : {}),
      width: typeof result.width === "number" ? result.width : null,
      height: typeof result.height === "number" ? result.height : null,
      contentType: result.contentType,
    };
  }

  async findOwned(userId: number, id: number): Promise<AgentImageAsset | null> {
    const found = await this.lookupOwned(userId,id);
    return found?.asset ?? null;
  }

  async transferSource(userId:number,id:number,signal?:AbortSignal) {
    const found = await this.lookupOwned(userId,id,signal);
    if (!found?.storedName || !found.storedName.startsWith(`${userId}/`)) return null;
    return {mediaKey:found.storedName, size:found.asset.size, contentType:found.asset.contentType};
  }

  private async lookupOwned(userId:number,id:number,signal?:AbortSignal) {
    if (!this.env.CONTENT_AUTOMATION_SERVICE_TOKEN) throw new Error("Content media contract is not configured");
    let response: Response;
    try {
      response = await fetchWithServiceBinding(this.env.CONTENT_AUTOMATION_SERVICE, internalEndpoint(this.env.CONTENT_AUTOMATION_SERVICE_URL,
        "/internal/content/media/find-owned"), {
        method: "POST",
        headers: { "content-type": "application/json", "x-dinqor-service-token": this.env.CONTENT_AUTOMATION_SERVICE_TOKEN },
        body: JSON.stringify({ userId, id }),
        redirect: "manual",
        signal: signal ? AbortSignal.any([signal,AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
      });
    } catch { throw new Error("Content media lookup failed"); }
    if (!response.ok) throw new Error("Content media lookup failed");
    const value: unknown = await response.json();
    if (value === null) return null;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Content media lookup returned invalid data");
    const result = value as Record<string, unknown>;
    if (typeof result.id !== "number" || !Number.isSafeInteger(result.id) || result.id !== id
      || typeof result.url !== "string" || typeof result.contentType !== "string") {
      throw new Error("Content media lookup returned invalid data");
    }
    return {storedName:typeof result.storedName === "string" ? result.storedName : null, asset:{
      id, url: result.url, contentType: result.contentType,
      ...(typeof result.publicUrl === "string" && result.publicUrl ? { publicUrl: result.publicUrl } : {}),
      width: typeof result.width === "number" ? result.width : null,
      height: typeof result.height === "number" ? result.height : null,
      originalName: typeof result.originalName === "string" ? result.originalName : "",
      size: typeof result.size === "number" ? result.size : undefined,
    }};
  }

  async readOwned(userId: number, id: number, signal?: AbortSignal): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    if (!this.env.CONTENT_AUTOMATION_SERVICE_TOKEN) throw new Error("Content media contract is not configured");
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      let response: Response;
      try {
        response = await fetchWithServiceBinding(this.env.CONTENT_AUTOMATION_SERVICE, internalEndpoint(this.env.CONTENT_AUTOMATION_SERVICE_URL,
          "/internal/content/media/read-owned"), {
          method: "POST",
          headers: { "content-type": "application/json", "x-dinqor-service-token": this.env.CONTENT_AUTOMATION_SERVICE_TOKEN },
          body: JSON.stringify({ userId, id }),
          redirect: "manual",
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
        });
      } catch {
        signal?.throwIfAborted();
        console.warn("agent.media.read.failed", {id, attempt, stage:"request"});
        if (!attempt) continue;
        throw new Error("Content media read failed");
      }
      if (!response.ok) console.warn("agent.media.read.failed", {id, attempt, stage:"headers", status:response.status});
      if (!attempt && [408, 500, 502, 503, 504].includes(response.status)) {
        await response.body?.cancel().catch(() => {});
        continue;
      }
      if (response.status === 404) { await response.body?.cancel().catch(() => {}); return null; }
      if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error("Content media read failed"); }
      const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      if (!contentType.startsWith("image/")) { await response.body?.cancel().catch(() => {}); throw new Error("Content media read returned a non-image"); }
      try {
        const bytes = new Uint8Array(await response.arrayBuffer());
        signal?.throwIfAborted();
        const size = response.headers.get("content-length");
        if (!bytes.length || (size && !response.headers.has("content-encoding") && Number(size) !== bytes.length)) throw new Error("Incomplete image");
        return { bytes, contentType };
      } catch {
        signal?.throwIfAborted();
        console.warn("agent.media.read.failed", {id, attempt, stage:"body", status:response.status});
        if (attempt) throw new Error("Content media stream failed");
      }
    }
  }
}
