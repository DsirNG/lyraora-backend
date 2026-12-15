export interface ObjectStorageEnvironment {
  STORAGE_SERVICE_URL?: string;
  STORAGE_SERVICE_TOKEN?: string;
  STORAGE_SERVICE_ENABLED?: string;
}

export function managedObjects(env: ObjectStorageEnvironment) {
  return env.STORAGE_SERVICE_ENABLED === "true";
}

export class ManagedObjectError extends Error {
  readonly status: number;
  constructor(status: number) {
    super("Storage center request failed");
    this.status = status;
  }
}

export async function storageObject(env: ObjectStorageEnvironment, purpose: string, key: string,
  method: "GET" | "PUT" | "DELETE", options: {
    bytes?: Uint8Array; contentType?: string; owner?: string; maxBytes?: number; url?: boolean;
    currentOnly?: boolean; bucket?: string; signal?: AbortSignal;
  } = {}): Promise<Response> {
  const root = new URL(env.STORAGE_SERVICE_URL ?? "https://invalid.invalid");
  if (!env.STORAGE_SERVICE_URL || !env.STORAGE_SERVICE_TOKEN || root.protocol !== "https:" ||
      root.username || root.password || root.pathname !== "/" || root.search || root.hash) {
    throw new ManagedObjectError(503);
  }
  const url = new URL("/v1/objects/" + purpose, root);
  url.searchParams.set("key", key);
  if (options.url) url.searchParams.set("operation", "url");
  if (options.maxBytes !== undefined) url.searchParams.set("maxBytes", String(options.maxBytes));
  if (options.currentOnly) url.searchParams.set("currentOnly", "1");
  if (options.bucket) url.searchParams.set("bucket", options.bucket);
  const headers = new Headers({ authorization: "Bearer " + env.STORAGE_SERVICE_TOKEN });
  if (options.owner) headers.set("x-owner", options.owner);
  if (options.contentType) headers.set("content-type", options.contentType);
  const timeout = AbortSignal.timeout(method === "PUT" ? 45_000 : 30_000);
  let response: Response;
  try {
    response = await fetch(url, { method, headers, body: options.bytes ? new Uint8Array(options.bytes).buffer : undefined,
      redirect: "manual", signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout });
  } catch {
    options.signal?.throwIfAborted();
    throw new ManagedObjectError(503);
  }
  if (!response.ok && response.status !== 404) {
    await response.body?.cancel();
    throw new ManagedObjectError(response.status >= 400 && response.status < 500 ? response.status : 503);
  }
  return response;
}

export async function writeStorageObject(
  env: ObjectStorageEnvironment,
  purpose: string,
  key: string,
  bytes: Uint8Array,
  contentType: string,
  owner?: string,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
) {
  const queueBackoffsMs = [1200, 2500, 5000, 8000];
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await storageObject(env, purpose, key, "PUT", { bytes, contentType, owner });
      await response.body?.cancel();
      if (!response.ok) throw new ManagedObjectError(response.status);
      return;
    } catch (error) {
      if (error instanceof ManagedObjectError && error.status === 429 && attempt < queueBackoffsMs.length) {
        const jitter = Math.floor(Math.random() * 400);
        await pause(queueBackoffsMs[attempt]! + jitter);
        continue;
      }
      throw error;
    }
  }
}

export async function deleteStorageObject(env: ObjectStorageEnvironment, purpose: string, key: string) {
  const response = await storageObject(env, purpose, key, "DELETE");
  await response.body?.cancel();
}

export async function signStorageObject(env: ObjectStorageEnvironment, purpose: string, key: string,
  options: { currentOnly?: boolean; bucket?: string } = {}) {
  const response = await storageObject(env, purpose, key, "GET", { ...options, url: true });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ManagedObjectError(response.status);
  }
  const payload = await response.json() as { data?: { url?: string } };
  const url = new URL(payload.data?.url ?? "");
  if (url.protocol !== "https:" || url.username || url.password) throw new ManagedObjectError(502);
  return url.toString();
}
