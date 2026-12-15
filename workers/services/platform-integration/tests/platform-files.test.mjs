import assert from "node:assert/strict";
import test from "node:test";
import rawWorker from "../.test-build/index.js";
import { workerWithAdminSettings } from "../../../scripts/admin-settings-fixture.mjs";
const integrationWorker = workerWithAdminSettings(rawWorker, "platform-integration");
import { handlePlatformFileRequest, handlePublicPlatformImageRequest } from "../.test-build/controllers/platform-file-controller.js";
import { PlatformFileStorageError } from "../.test-build/interfaces/platform-file-storage.js";
import { AliyunPlatformFileStorageMapper } from "../.test-build/mappers/aliyun-platform-file-storage-mapper.js";
import { PlatformFileService } from "../.test-build/services/platform-file-service.js";

function fileFixture() {
  const rows = new Map();
  const objects = new Map();
  const repository = {
    rows,
    async create(asset) {
      rows.set(asset.storedName, { ...asset, createdAt: "2026-01-01T00:00:00Z" });
    },
    async find(storedName) { return rows.get(storedName) ?? null; },
    async delete(storedName) { rows.delete(storedName); },
  };
  const storage = {
    objects,
    async put(objectKey, body, contentType) {
      objects.set(objectKey, { body: new Uint8Array(body), contentType });
    },
    async read(objectKey, maxBytes) {
      const object = objects.get(objectKey);
      if (!object) return null;
      assert.ok(object.body.byteLength <= maxBytes);
      return { body: new Response(object.body).body, contentType: object.contentType };
    },
    async delete(objectKey) { objects.delete(objectKey); },
  };
  return { repository, storage, service: new PlatformFileService(repository, storage) };
}

function createFile(name = "image.png", type = "image/png", bytes = "png-data") {
  return new File([bytes], name, { type });
}

function request(path, { method = "GET", formData, token = "platform-token", userId } = {}) {
  const headers = {
    ...(token ? { "x-dinqor-service-token": token } : {}),
    ...(userId ? { "x-user-id": String(userId) } : {}),
  };
  if (formData) headers["content-type"] = `multipart/form-data; boundary=${formData.boundary ?? ""}`;
  return new Request(`https://platform.test${path}`, {
    method,
    headers: formData ? undefined : headers,
    ...(formData ? { body: formData } : {}),
  });
}

test("Platform file service stores bytes in OSS and only metadata in its repository", async () => {
  const fixture = fileFixture();
  const result = await fixture.service.upload(42, createFile("portrait.PNG"), "avatar");
  assert.equal(result.originalName, "portrait.PNG");
  assert.equal(result.extension, "png");
  assert.match(result.url, /^\/api\/download\/[0-9a-f-]{36}\.png$/);

  const asset = fixture.repository.rows.get(result.storedName);
  assert.equal(asset.userId, 42);
  assert.equal(asset.objectKey, `avatars/${result.storedName}`);
  assert.equal(asset.byteSize, 8);
  assert.match(asset.contentSha256, /^[a-f0-9]{64}$/);
  assert.equal(Object.hasOwn(asset, "content"), false);
  assert.equal(new TextDecoder().decode(fixture.storage.objects.get(asset.objectKey).body), "png-data");

  const downloaded = await fixture.service.download(result.storedName);
  assert.equal(downloaded.asset.originalName, "portrait.PNG");
  assert.equal(await new Response(downloaded.object.body).text(), "png-data");
});

test("Platform OSS failures expose only a safe status, error code, and request ID for diagnostics", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    "<Error><Code>AccessDenied</Code><Message>private provider response</Message></Error>",
    { status: 403, headers: { "x-oss-request-id": "oss-request-123" } },
  );
  try {
    const mapper = new AliyunPlatformFileStorageMapper({
      ALIYUN_OSS_ACCESS_KEY_ID: "test-access-key",
      ALIYUN_OSS_ACCESS_KEY_SECRET: "test-access-secret",
      ALIYUN_OSS_ENDPOINT: "oss-cn-beijing.aliyuncs.com",
      ALIYUN_OSS_REGION: "cn-beijing",
      ALIYUN_OSS_BUCKET: "dinqor",
    });
    await assert.rejects(
      mapper.put("avatars/diagnostic.png", new Uint8Array([1]), "image/png"),
      (error) => error instanceof PlatformFileStorageError
        && error.operation === "put"
        && error.status === 403
        && error.code === "AccessDenied"
        && error.requestId === "oss-request-123"
        && !error.message.includes("private provider response"),
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("Platform file service validates input and removes earlier objects when a batch fails", async () => {
  const fixture = fileFixture();
  await assert.rejects(
    fixture.service.upload(42, createFile("bad.html", "text/html"), "upload"),
    (error) => error.status === 400,
  );
  await assert.rejects(fixture.service.upload(0, createFile(), "upload"), (error) => error.status === 401);
  await assert.rejects(fixture.service.upload(42, new File([], "empty.png", { type: "image/png" }), "upload"),
    (error) => error.status === 400);

  const files = [createFile("ok.png"), createFile("bad.html", "text/html")];
  await assert.rejects(fixture.service.uploadBatch(42, files), (error) => error.status === 400);
  assert.equal(fixture.repository.rows.size, 0);
  assert.equal(fixture.storage.objects.size, 0);
  await assert.rejects(fixture.service.download("../../secret"), (error) => error.status === 400);
});

test("Platform upload controller requires projected identity and supports multipart uploads", async () => {
  const fixture = fileFixture();
  const deniedForm = new FormData();
  deniedForm.append("file", createFile());
  const denied = await handlePlatformFileRequest(
    new Request("https://platform.test/api/upload/oss", { method: "POST", body: deniedForm }),
    { INTERNAL_SERVICE_TOKEN: "platform-token" },
    fixture.service,
  );
  assert.equal(denied.status, 401);

  const form = new FormData();
  form.append("file", createFile("camera.webp", "image/webp"));
  form.append("type", "video");
  const uploaded = await handlePlatformFileRequest(
    new Request("https://platform.test/api/upload/oss", {
      method: "POST",
      headers: { "x-user-id": "42" },
      body: form,
    }),
    { INTERNAL_SERVICE_TOKEN: "platform-token" },
    fixture.service,
  );
  assert.equal(uploaded.status, 200);
  const payload = await uploaded.json();
  assert.equal(payload.code, 200);
  assert.equal(fixture.repository.rows.get(payload.data.storedName).objectKey,
    `videos/${payload.data.storedName}`);
  assert.equal(payload.data.url, `https://platform.test/api/public/files/${payload.data.storedName}`);

  const image = await handlePublicPlatformImageRequest(new Request(payload.data.url), fixture.service);
  assert.equal(image.status, 200);
  assert.match(image.headers.get("content-disposition"), /^inline;/);
  assert.equal(image.headers.get("content-type"), "image/webp");
});

test("Platform file controller serves inline images and protects internal file contracts", async () => {
  const fixture = fileFixture();
  const file = await fixture.service.upload(42, createFile("avatar.png"), "avatar");
  const env = { INTERNAL_SERVICE_TOKEN: "platform-token" };
  const denied = await handlePlatformFileRequest(
    new Request(`https://platform.test/internal/integration/files/download/${file.storedName}`),
    { ...env, INTERNAL_SERVICE_TOKEN: "wrong-token" }, fixture.service,
  );
  assert.equal(denied.status, 401);

  const internal = await handlePlatformFileRequest(
    new Request(`https://platform.test/internal/integration/files/download/${file.storedName}`, {
      headers: { "x-dinqor-service-token": "platform-token" },
    }), env, fixture.service,
  );
  assert.equal(internal.status, 200);
  assert.equal(internal.headers.get("content-type"), "image/png");
  assert.match(internal.headers.get("content-disposition"), /filename\*=UTF-8''avatar\.png/);
  assert.equal(await internal.text(), "png-data");

  const exported = await handlePlatformFileRequest(
    new Request("https://platform.test/api/export/csv?type=blog"), env, fixture.service,
  );
  assert.equal(exported.status, 200);
  assert.equal(exported.headers.get("content-type"), "text/csv;charset=UTF-8");
  assert.match(await exported.text(), /Spring Boot/);
});

test("public image route is unauthenticated, inline, and limited to image assets", async () => {
  const fixture = fileFixture();
  const image = await fixture.service.upload(42, createFile("avatar.png"), "avatar");
  const response = await handlePublicPlatformImageRequest(
    new Request(`https://platform.test/api/public/files/${image.storedName}`),
    fixture.service,
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.match(response.headers.get("content-disposition"), /^inline;/);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(response.headers.get("cross-origin-resource-policy"), "cross-origin");
  assert.equal(await response.text(), "png-data");

  const document = await fixture.service.upload(42, createFile("notes.txt", "text/plain", "private"), "upload");
  const denied = await handlePublicPlatformImageRequest(
    new Request(`https://platform.test/api/public/files/${document.storedName}`),
    fixture.service,
  );
  assert.equal(denied.status, 404);
});

test("Platform worker bypasses service auth only for public image reads", async () => {
  const storedName = "2fcc52bb-68ba-4cb1-88b7-dcc73bb4c76e.png";
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("png-data", {
    status: 200,
    headers: { "content-type": "image/png", "content-length": "8" },
  });
  const env = {
    DB: {
      prepare() {
        return {
          bind() {
            return {
              async first() {
                return {
                  storedName,
                  userId: 42,
                  originalName: "avatar.png",
                  objectKey: `avatars/${storedName}`,
                  byteSize: 8,
                  contentType: "image/png",
                  extension: "png",
                  contentSha256: "0".repeat(64),
                  createdAt: "2026-01-01T00:00:00Z",
                };
              },
            };
          },
        };
      },
    },
    INTERNAL_SERVICE_TOKEN: "platform-token",
    ALIYUN_OSS_ACCESS_KEY_ID: "test-access-key",
    ALIYUN_OSS_ACCESS_KEY_SECRET: "test-access-secret",
    ALIYUN_OSS_ENDPOINT: "oss-cn-beijing.aliyuncs.com",
    ALIYUN_OSS_REGION: "cn-beijing",
    ALIYUN_OSS_BUCKET: "dinqor",
    PLATFORM_OSS_PREFIX: "platform-files",
  };
  try {
    const image = await integrationWorker.fetch(
      new Request(`https://platform.test/api/public/files/${storedName}`),
      env,
      { waitUntil() {} },
    );
    assert.equal(image.status, 200);
    assert.equal(image.headers.get("content-type"), "image/png");
    assert.match(image.headers.get("content-disposition"), /^inline;/);

    const legacyInlineImage = await integrationWorker.fetch(
      new Request(`https://platform.test/api/download/${storedName}?inline=1`),
      env,
      { waitUntil() {} },
    );
    assert.equal(legacyInlineImage.status, 200);
    assert.equal(legacyInlineImage.headers.get("content-type"), "image/png");

    const protectedDownload = await integrationWorker.fetch(
      new Request(`https://platform.test/api/download/${storedName}`), env, { waitUntil() {} },
    );
    assert.equal(protectedDownload.status, 401);
  } finally {
    globalThis.fetch = previousFetch;
  }
});


test("private downloads enforce ownership", async () => {
  const f = fileFixture();
  const file = await f.service.upload(42, createFile("private.pdf", "application/pdf", "private"), "upload");
  const path = `/api/download/${file.storedName}`;
  const env = { INTERNAL_SERVICE_TOKEN: "platform-token" };
  assert.equal((await handlePlatformFileRequest(request(path), env, f.service)).status, 401);
  assert.equal((await handlePlatformFileRequest(request(path, { userId: 7 }), env, f.service)).status, 404);
  const response = await handlePlatformFileRequest(request(path, { userId: 42 }), env, f.service);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
});


test("upload responses never leak workers.dev origin and honor PLATFORM_PUBLIC_BASE_URL", async () => {
  const f = fileFixture();
  const form = new FormData();
  form.set("file", createFile("logo.png", "image/png", "png-bytes"));
  const proxiedReq = new Request(
    "https://dinqor-platform-integration.dinqor-web.workers.dev/api/upload/oss",
    { method: "POST", headers: { "x-user-id": "42" }, body: form },
  );
  const resDefault = await handlePlatformFileRequest(
    proxiedReq,
    { INTERNAL_SERVICE_TOKEN: "platform-token" },
    f.service,
  );
  assert.equal(resDefault.status, 200);
  const bodyDefault = await resDefault.json();
  assert.ok(bodyDefault.data.url.startsWith("https://api.xiaodongding.dpdns.org/api/public/files/"));
  assert.ok(!bodyDefault.data.url.includes(".workers.dev"));

  const form2 = new FormData();
  form2.set("file", createFile("logo2.png", "image/png", "png-bytes-2"));
  const proxiedReq2 = new Request(
    "https://dinqor-platform-integration.dinqor-web.workers.dev/api/upload/oss",
    { method: "POST", headers: { "x-user-id": "42" }, body: form2 },
  );
  const resConfigured = await handlePlatformFileRequest(
    proxiedReq2,
    { INTERNAL_SERVICE_TOKEN: "platform-token", PLATFORM_PUBLIC_BASE_URL: "https://api.dinqor.cn" },
    f.service,
  );
  assert.equal(resConfigured.status, 200);
  const bodyConfigured = await resConfigured.json();
  assert.ok(bodyConfigured.data.url.startsWith("https://api.dinqor.cn/api/public/files/"));
});