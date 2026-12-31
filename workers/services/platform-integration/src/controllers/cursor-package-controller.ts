import { adminObject, adminSuccess, apiError, projectedAdmin } from "@dinqor/worker-runtime";
import {
  createOssObjectUrl,
  inferOssRegion,
  signedOssDeleteHeaders,
  signedOssGetHeaders,
  signedOssPostHeaders,
  signedOssPutHeaders,
  type OssV4Credentials,
} from "@dinqor/worker-runtime/oss";
import type { PlatformEnvironment } from "../interfaces/platform-environment.js";
import type { PlatformFileRepository } from "../interfaces/platform-file-repository.js";
import { resolvePlatformPublicOrigin } from "../services/public-origin.js";

const UPLOAD_ROOT = "/api/admin/cursor-themes/uploads/";
const PUBLIC_PREFIX = "/api/public/cursor-packages/";
const INTERNAL_PREFIX = "/internal/v1/cursor-packages/";
const PACKAGE_PREFIX = "cursor-packages/";
const CHUNK_SIZE_BYTES = 8 * 1024 * 1024;
const MAX_PART_BYTES = 16 * 1024 * 1024;
const STORED_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(zip|png|jpg|jpeg)$/;
const UPLOAD_ID_RE = /^[A-Za-z0-9._~-]{8,256}$/;
const ETAG_RE = /^"?[A-Fa-f0-9-]{1,128}"?$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const ALLOWED_TYPES: Record<string, string> = {
  zip: "application/zip",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
};

function safeOriginalName(value: unknown, fallbackExt: string): string {
  const raw = typeof value === "string" ? value.split(/[\\/]/).pop() ?? "" : "";
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "_").trim().slice(0, 255);
  return cleaned || `cursor-package.${fallbackExt}`;
}

function extensionFromName(name: string, contentType: string): string | null {
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
  if (ext && ALLOWED_TYPES[ext]) return ext;
  const ct = contentType.trim().toLowerCase();
  if (ct === "application/zip" || ct === "application/x-zip-compressed") return "zip";
  if (ct === "image/png") return "png";
  if (ct === "image/jpeg") return "jpg";
  return null;
}

function ossCredentials(env: PlatformEnvironment): OssV4Credentials {
  const id = env.ALIYUN_OSS_ACCESS_KEY_ID;
  const secret = env.ALIYUN_OSS_ACCESS_KEY_SECRET;
  const endpoint = env.ALIYUN_OSS_ENDPOINT;
  if (!id || !secret || !endpoint) throw new Error("OSS credentials are not configured");
  const region = env.ALIYUN_OSS_REGION ?? inferOssRegion(endpoint);
  if (!region) throw new Error("OSS region is not configured");
  return { accessKeyId: id, accessKeySecret: secret, region };
}

function ossObjectUrl(env: PlatformEnvironment, objectKey: string, bucket = env.ALIYUN_OSS_BUCKET): URL {
  if (!env.ALIYUN_OSS_ENDPOINT) throw new Error("OSS endpoint is not configured");
  const prefix = env.PLATFORM_OSS_PREFIX ?? "platform-files";
  return createOssObjectUrl(env.ALIYUN_OSS_ENDPOINT, `${prefix}/${objectKey}`, bucket);
}

function bucketCandidates(env: PlatformEnvironment): Array<string | undefined> {
  const current = env.ALIYUN_OSS_BUCKET;
  const legacy = env.ALIYUN_OSS_LEGACY_BUCKET;
  return legacy && legacy !== current ? [current, legacy] : [current];
}

function encodedFilename(filename: string): string {
  return encodeURIComponent(filename).replace(/[!'()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function contentDisposition(filename: string, disposition: "inline" | "attachment"): string {
  const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodedFilename(filename)}`;
}

async function streamCursorAsset(
  storedName: string,
  env: PlatformEnvironment,
  repository: PlatformFileRepository,
  fetcher: typeof fetch,
  publicCache: boolean,
): Promise<Response> {
  if (!STORED_NAME_RE.test(storedName)) return new Response(null, { status: 404 });
  const asset = await repository.find(storedName);
  if (!asset || asset.objectKey !== `${PACKAGE_PREFIX}${storedName}`) {
    return new Response(null, { status: 404 });
  }
  const credentials = ossCredentials(env);
  for (const bucket of bucketCandidates(env)) {
    const objectUrl = ossObjectUrl(env, asset.objectKey, bucket);
    const response = await fetcher(objectUrl, {
      method: "GET",
      headers: await signedOssGetHeaders(objectUrl, credentials),
      redirect: "manual",
      signal: AbortSignal.timeout(300_000),
    });
    if (response.status === 404) { await response.body?.cancel(); continue; }
    if (!response.ok) { await response.body?.cancel(); return apiError(502, "资源下载失败，请稍后重试"); }
    const isImage = asset.contentType.toLowerCase().startsWith("image/");
    const headers: Record<string, string> = {
      "cache-control": publicCache ? "public, max-age=31536000, immutable" : "private, no-store",
      "content-disposition": contentDisposition(asset.originalName, isImage ? "inline" : "attachment"),
      "content-length": String(asset.byteSize),
      "content-type": asset.contentType,
      "x-content-type-options": "nosniff",
    };
    if (publicCache) {
      headers["access-control-allow-origin"] = "*";
      headers["cross-origin-resource-policy"] = "cross-origin";
    }
    return new Response(response.body, { status: 200, headers });
  }
  return new Response(null, { status: 404 });
}

/** Internal service-token streaming download for authorized cursor packages and previews (no size cap). */
export async function handleInternalCursorPackageRequest(
  request: Request,
  env: PlatformEnvironment,
  repository: PlatformFileRepository,
  fetcher: typeof fetch = fetch,
): Promise<Response | null> {
  if (request.method !== "GET") return null;
  const url = new URL(request.url);
  if (!url.pathname.startsWith(INTERNAL_PREFIX)) return null;
  const storedName = url.pathname.slice(INTERNAL_PREFIX.length);
  return streamCursorAsset(storedName, env, repository, fetcher, false);
}

/** Public streaming download for preview images only; ZIP packages require core entitlement authorization. */
export async function handlePublicCursorPackageRequest(
  request: Request,
  env: PlatformEnvironment,
  repository: PlatformFileRepository,
  fetcher: typeof fetch = fetch,
): Promise<Response | null> {
  if (request.method !== "GET") return null;
  const url = new URL(request.url);
  if (!url.pathname.startsWith(PUBLIC_PREFIX)) return null;
  const storedName = url.pathname.slice(PUBLIC_PREFIX.length);
  if (!STORED_NAME_RE.test(storedName)) return new Response(null, { status: 404 });
  if (storedName.toLowerCase().endsWith(".zip")) {
    return apiError(403, "该主题包需通过授权接口下载");
  }
  return streamCursorAsset(storedName, env, repository, fetcher, true);
}

/**
 * Admin-only OSS multipart upload endpoints for cursor themes.
 * Chunks stay <= 8 MB so packages of arbitrary size upload reliably through Workers without OOM or CORS setup.
 */
export async function handleAdminCursorPackageUploadRequest(
  request: Request,
  env: PlatformEnvironment,
  repository: PlatformFileRepository,
  fetcher: typeof fetch = fetch,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(UPLOAD_ROOT)) return null;
  if (request.method !== "POST") return apiError(405, "请求方法不支持");

  const admin = projectedAdmin(request);
  if (admin instanceof Response) return admin;
  const action = url.pathname.slice(UPLOAD_ROOT.length);
  const credentials = ossCredentials(env);

  if (action === "init") {
    const body = await adminObject(request);
    if (body instanceof Response) return body;
    const rawName = typeof body.filename === "string" ? body.filename : "";
    const rawType = typeof body.contentType === "string" ? body.contentType : "";
    const ext = extensionFromName(rawName, rawType);
    if (!ext) return apiError(400, "仅支持上传 ZIP 光标包或 PNG/JPG 预览图片");
    const contentType = ALLOWED_TYPES[ext];
    const storedName = `${crypto.randomUUID()}.${ext}`;
    const objectKey = `${PACKAGE_PREFIX}${storedName}`;
    const initUrl = ossObjectUrl(env, objectKey);
    initUrl.search = "?uploads";

    const response = await fetcher(initUrl, {
      method: "POST",
      headers: await signedOssPostHeaders(initUrl, credentials, contentType),
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    const xml = await response.text().catch(() => "");
    if (!response.ok) return apiError(502, "初始化分片上传失败，请稍后重试");
    const uploadId = xml.match(/<UploadId>([^<]+)<\/UploadId>/i)?.[1]?.trim();
    if (!uploadId || !UPLOAD_ID_RE.test(uploadId)) return apiError(502, "OSS 未返回有效的 UploadId");

    const publicOrigin = resolvePlatformPublicOrigin(env, request.url);
    return adminSuccess({
      storedName,
      uploadId,
      contentType,
      chunkSize: CHUNK_SIZE_BYTES,
      url: `${publicOrigin}${PUBLIC_PREFIX}${encodeURIComponent(storedName)}`,
    });
  }

  if (action === "part") {
    const storedName = url.searchParams.get("storedName") ?? "";
    const uploadId = url.searchParams.get("uploadId") ?? "";
    const partNumber = Number(url.searchParams.get("partNumber"));
    if (!STORED_NAME_RE.test(storedName) || !UPLOAD_ID_RE.test(uploadId) || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
      return apiError(400, "分片参数不正确");
    }
    const declared = request.headers.get("content-length");
    if (declared && (!/^\d+$/.test(declared) || Number(declared) > MAX_PART_BYTES)) {
      return apiError(413, "单个分片超过上限");
    }
    const chunk = new Uint8Array(await request.arrayBuffer());
    if (chunk.byteLength === 0 || chunk.byteLength > MAX_PART_BYTES) {
      return apiError(400, "分片内容为空或超过上限");
    }
    const partUrl = ossObjectUrl(env, `${PACKAGE_PREFIX}${storedName}`);
    partUrl.searchParams.set("partNumber", String(partNumber));
    partUrl.searchParams.set("uploadId", uploadId);

    const response = await fetcher(partUrl, {
      method: "PUT",
      headers: await signedOssPutHeaders(partUrl, credentials, "application/octet-stream"),
      body: chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength) as ArrayBuffer,
      redirect: "manual",
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) { await response.body?.cancel(); return apiError(502, `分片 ${partNumber} 上传失败，请重试`); }
    const etag = response.headers.get("etag")?.trim();
    await response.body?.cancel();
    if (!etag || !ETAG_RE.test(etag)) return apiError(502, "OSS 未返回有效的分片 ETag");
    return adminSuccess({ partNumber, etag });
  }

  if (action === "complete") {
    const body = await adminObject(request);
    if (body instanceof Response) return body;
    const storedName = typeof body.storedName === "string" ? body.storedName : "";
    const uploadId = typeof body.uploadId === "string" ? body.uploadId : "";
    const sha256 = typeof body.sha256 === "string" ? body.sha256.trim().toLowerCase() : "";
    const byteSize = Number(body.byteSize);
    const partsRaw = Array.isArray(body.parts) ? body.parts : [];
    if (!STORED_NAME_RE.test(storedName) || !UPLOAD_ID_RE.test(uploadId) || !SHA256_RE.test(sha256) || !Number.isSafeInteger(byteSize) || byteSize <= 0 || partsRaw.length === 0 || partsRaw.length > 10000) {
      return apiError(400, "完成上传参数不正确");
    }
    const parts: Array<{ partNumber: number; etag: string }> = [];
    const seen = new Set<number>();
    for (const entry of partsRaw) {
      if (!entry || typeof entry !== "object") return apiError(400, "分片清单格式不正确");
      const partNumber = Number((entry as { partNumber?: unknown }).partNumber);
      const etag = typeof (entry as { etag?: unknown }).etag === "string" ? (entry as { etag: string }).etag.trim() : "";
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000 || seen.has(partNumber) || !ETAG_RE.test(etag)) {
        return apiError(400, "分片清单无效");
      }
      seen.add(partNumber);
      parts.push({ partNumber, etag: etag.startsWith("\"") ? etag : `"${etag}"` });
    }
    parts.sort((a, b) => a.partNumber - b.partNumber);

    const ext = storedName.slice(storedName.lastIndexOf(".") + 1).toLowerCase();
    const contentType = ALLOWED_TYPES[ext];
    const objectKey = `${PACKAGE_PREFIX}${storedName}`;
    const completeUrl = ossObjectUrl(env, objectKey);
    completeUrl.searchParams.set("uploadId", uploadId);
    const xmlBody = `<CompleteMultipartUpload>${parts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;

    const response = await fetcher(completeUrl, {
      method: "POST",
      headers: await signedOssPostHeaders(completeUrl, credentials, "application/xml"),
      body: xmlBody,
      redirect: "manual",
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text().catch(() => "");
    if (!response.ok || /<Error>/i.test(text)) {
      return apiError(502, "合并上传分片失败，请重试");
    }

    const originalName = safeOriginalName(body.originalName, ext);
    await repository.create({
      storedName,
      userId: admin,
      originalName,
      objectKey,
      byteSize,
      contentType,
      extension: ext,
      contentSha256: sha256,
    });
    const publicOrigin = resolvePlatformPublicOrigin(env, request.url);
    return adminSuccess({
      storedName,
      url: `${publicOrigin}${PUBLIC_PREFIX}${encodeURIComponent(storedName)}`,
      size: byteSize,
      contentType,
      sha256,
    });
  }

  if (action === "abort") {
    const body = await adminObject(request);
    if (body instanceof Response) return body;
    const storedName = typeof body.storedName === "string" ? body.storedName : "";
    const uploadId = typeof body.uploadId === "string" ? body.uploadId : "";
    if (!STORED_NAME_RE.test(storedName) || !UPLOAD_ID_RE.test(uploadId)) return apiError(400, "参数不正确");
    const abortUrl = ossObjectUrl(env, `${PACKAGE_PREFIX}${storedName}`);
    abortUrl.searchParams.set("uploadId", uploadId);
    const response = await fetcher(abortUrl, {
      method: "DELETE",
      headers: await signedOssDeleteHeaders(abortUrl, credentials),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    await response.body?.cancel();
    return adminSuccess({ aborted: true });
  }

  return apiError(404, "上传接口不存在");
}
