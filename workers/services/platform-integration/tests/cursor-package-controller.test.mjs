import assert from "node:assert/strict";
import test from "node:test";
import {
  handleAdminCursorPackageUploadRequest,
  handleInternalCursorPackageRequest,
  handlePublicCursorPackageRequest,
} from "../.test-build/controllers/cursor-package-controller.js";

const env = {
  ALIYUN_OSS_ACCESS_KEY_ID: "test-ak",
  ALIYUN_OSS_ACCESS_KEY_SECRET: "test-sk",
  ALIYUN_OSS_ENDPOINT: "oss-cn-beijing.aliyuncs.com",
  ALIYUN_OSS_REGION: "cn-beijing",
  ALIYUN_OSS_BUCKET: "dinqor",
  PLATFORM_OSS_PREFIX: "platform-files",
  PLATFORM_PUBLIC_BASE_URL: "https://api.example.test",
};

function memoryRepo() {
  const rows = new Map();
  return {
    rows,
    async create(asset) { rows.set(asset.storedName, { ...asset, createdAt: new Date().toISOString() }); },
    async find(name) { return rows.get(name) ?? null; },
    async delete(name) { rows.delete(name); },
  };
}

test("admin cursor package multipart upload completes and streams publicly without ownership check", async () => {
  const repo = memoryRepo();
  const ossObjects = new Map();
  const parts = new Map();
  const mockFetch = async (url, init) => {
    const parsed = new URL(url.toString());
    if (init.method === "POST" && parsed.search === "?uploads") {
      return new Response("<InitiateMultipartUploadResult><UploadId>up-12345678</UploadId></InitiateMultipartUploadResult>", { status: 200 });
    }
    if (init.method === "PUT" && parsed.searchParams.has("partNumber")) {
      const partNo = Number(parsed.searchParams.get("partNumber"));
      parts.set(partNo, new Uint8Array(init.body));
      return new Response(null, { status: 200, headers: { etag: `"deadbeef-${partNo}"` } });
    }
    if (init.method === "POST" && parsed.searchParams.get("uploadId") === "up-12345678") {
      const first = parts.get(1) ?? new Uint8Array();
      const second = parts.get(2) ?? new Uint8Array();
      const merged = new Uint8Array(first.length + second.length);
      merged.set(first, 0);
      merged.set(second, first.length);
      ossObjects.set(parsed.pathname, merged);
      return new Response("<CompleteMultipartUploadResult><Key>ok</Key></CompleteMultipartUploadResult>", { status: 200 });
    }
    if (init.method === "GET") {
      const data = ossObjects.get(parsed.pathname);
      return data ? new Response(data, { status: 200 }) : new Response(null, { status: 404 });
    }
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    return new Response("unexpected", { status: 500 });
  };

  // Unauthorized check
  const denied = await handleAdminCursorPackageUploadRequest(
    new Request("https://api.example.test/api/admin/cursor-themes/uploads/init", {
      method: "POST", headers: { "content-type": "application/json", "x-user-id": "1", "x-user-role": "USER" },
      body: JSON.stringify({ filename: "cat.zip", contentType: "application/zip" }),
    }), env, repo, mockFetch);
  assert.equal(denied.status, 403);

  const adminHeaders = { "content-type": "application/json", "x-user-id": "9", "x-user-role": "ADMIN" };
  const initRes = await handleAdminCursorPackageUploadRequest(
    new Request("https://api.example.test/api/admin/cursor-themes/uploads/init", {
      method: "POST", headers: adminHeaders,
      body: JSON.stringify({ filename: "cat.zip", contentType: "application/zip" }),
    }), env, repo, mockFetch);
  assert.equal(initRes.status, 200);
  const init = (await initRes.json()).data;
  assert.equal(init.uploadId, "up-12345678");
  assert.equal(init.url, `https://api.example.test/api/public/cursor-packages/${init.storedName}`);

  const chunk1 = new TextEncoder().encode("PK-part1-");
  const chunk2 = new TextEncoder().encode("PK-part2");
  const etags = [];
  for (const [idx, chunk] of [[1, chunk1], [2, chunk2]]) {
    const res = await handleAdminCursorPackageUploadRequest(
      new Request(`https://api.example.test/api/admin/cursor-themes/uploads/part?storedName=${init.storedName}&uploadId=${init.uploadId}&partNumber=${idx}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream", "x-user-id": "9", "x-user-role": "ADMIN" },
        body: chunk,
      }), env, repo, mockFetch);
    assert.equal(res.status, 200);
    etags.push((await res.json()).data);
  }

  const completeRes = await handleAdminCursorPackageUploadRequest(
    new Request("https://api.example.test/api/admin/cursor-themes/uploads/complete", {
      method: "POST", headers: adminHeaders,
      body: JSON.stringify({
        storedName: init.storedName, uploadId: init.uploadId, originalName: "cat.zip",
        byteSize: chunk1.length + chunk2.length, sha256: "b".repeat(64), parts: etags,
      }),
    }), env, repo, mockFetch);
  assert.equal(completeRes.status, 200);

  // Direct anonymous GET on ZIP packages is blocked (must go through Core entitlement endpoint).
  const pubZipRes = await handlePublicCursorPackageRequest(
    new Request(init.url, { method: "GET" }), env, repo, mockFetch);
  assert.equal(pubZipRes.status, 403);

  // Internal service endpoint streams ZIP with private no-store cache headers.
  const internalRes = await handleInternalCursorPackageRequest(
    new Request(`https://api.example.test/internal/v1/cursor-packages/${init.storedName}`, { method: "GET" }), env, repo, mockFetch);
  assert.equal(internalRes.status, 200);
  assert.equal(internalRes.headers.get("cache-control"), "private, no-store");
  assert.equal(await internalRes.text(), "PK-part1-PK-part2");

  // Preview images stay publicly streamable with CORS.
  const imgName = "22222222-2222-2222-2222-222222222222.png";
  const imgBytes = new Uint8Array([137, 80, 78, 71]);
  ossObjects.set(`/platform-files/cursor-packages/${imgName}`, imgBytes);
  repo.rows.set(imgName, {
    storedName: imgName,
    objectKey: `cursor-packages/${imgName}`,
    contentType: "image/png", originalName: "cover.png", byteSize: imgBytes.length,
  });
  const pubImgRes = await handlePublicCursorPackageRequest(
    new Request(`https://api.example.test/api/public/cursor-packages/${imgName}`, { method: "GET" }), env, repo, mockFetch);
  assert.equal(pubImgRes.status, 200);
  assert.equal(pubImgRes.headers.get("access-control-allow-origin"), "*");

  // Non-cursor-package object keys are never exposed even internally.
  repo.rows.set("11111111-1111-1111-1111-111111111111.zip", {
    storedName: "11111111-1111-1111-1111-111111111111.zip",
    objectKey: "uploads/11111111-1111-1111-1111-111111111111.zip",
    contentType: "application/zip", originalName: "private.zip", byteSize: 10,
  });
  const blocked = await handleInternalCursorPackageRequest(
    new Request("https://api.example.test/internal/v1/cursor-packages/11111111-1111-1111-1111-111111111111.zip"),
    env, repo, mockFetch);
  assert.equal(blocked.status, 404);
});
