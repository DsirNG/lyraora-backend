import assert from "node:assert/strict";
import test, { mock, afterEach } from "node:test";
import { OssBlogMediaMapper } from "../.test-build/mappers/oss-blog-media-mapper.js";
afterEach(() => mock.restoreAll());
import { handleBlogMediaRequest } from "../.test-build/controllers/blog-media-controller.js";
import { BlogMediaService } from "../.test-build/services/blog-media-service.js";
import { createPrivateOssMediaSigner } from "../.test-build/services/private-oss-media-signer.js";
import rawWorker from "../.test-build/index.js";
import { workerWithAdminSettings } from "../../../scripts/admin-settings-fixture.mjs";
const worker = workerWithAdminSettings(rawWorker, "content-automation");

const tinyPng = Uint8Array.from(Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000b4944415408d763f8cfc000000301010018dd8db10000000049454e44ae426082",
  "hex",
));

function setup() {
  const rows = [];
  const objects = new Map();
  let nextId = 1;
  const repository = {
    async countImages(userId, contentType, keyword) {
      return rows.filter((row) => row.userId === userId && (!contentType || row.contentType === contentType)
        && (!keyword || row.originalName.toLowerCase().includes(keyword.toLowerCase()))).length;
    },
    async listImages(userId, contentType, keyword, limit, offset = 0) {
      return rows.filter((row) => row.userId === userId && (!contentType || row.contentType === contentType)
        && (!keyword || row.originalName.toLowerCase().includes(keyword.toLowerCase())))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id).slice(offset, offset + limit);
    },
    async countAgentImages(userId) { return rows.filter((row) => row.userId === userId && row.sourceType === "agent_generated").length; },
    async listAgentImages(userId, limit, offset) {
      return rows.filter((row) => row.userId === userId && row.sourceType === "agent_generated")
        .sort((a, b) => b.id - a.id).slice(offset, offset + limit);
    },
    async findOwned(userId, id) { return rows.find((row) => row.id === id && row.userId === userId) ?? null; },
    async listByTask(userId, taskId) { return rows.filter((row) => row.userId === userId && row.agentTaskId === taskId); },
    async listRecentGenerated(userId, limit) {
      return rows.filter((row) => row.userId === userId && row.sourceType === "agent_generated")
        .sort((a, b) => b.id - a.id).slice(0, limit);
    },
    async findPublicByStoredName(storedName) { return rows.find((row) => row.storedName === storedName) ?? null; },
    async deleteOwned(userId, id) {
      const index = rows.findIndex((row) => row.id === id && row.userId === userId);
      if (index < 0) return false;
      rows.splice(index, 1);
      return true;
    },
    async insert(input) {
      const row = { ...input, id: nextId++, width: input.width ?? null, height: input.height ?? null,
        agentTaskId: input.agentTaskId ?? null, generationMeta: input.generationMeta ?? null,
        createdAt: new Date(1_800_000_000_000 + nextId).toISOString() };
      rows.push(row);
      return row;
    },
  };
  const uploaded = [];
  const deleted = [];
  const storage = {
    async upload(key, bytes, contentType) {
      uploaded.push({ key, bytes: bytes.byteLength, contentType });
      objects.set(key, new Uint8Array(bytes));
      return { url: `https://cdn.example.test/photos/blog/${key}`, storedName: key };
    },
    async read(key) {
      const bytes = objects.get(key);
      return bytes ? { body: new Response(bytes).body } : null;
    },
    async delete(key) { deleted.push(key); },
  };
  return { rows, repository, storage, uploaded, deleted, service: new BlogMediaService(repository, storage) };
}

test("media upload keeps bytes in OSS and stores owner metadata and PNG dimensions in D1", async () => {
  const { service, rows, uploaded } = setup();
  const saved = await service.uploadImage({ userId: 42, bytes: tinyPng, originalName: "C:\\images\\cover.png", contentType: "image/png" });
  assert.equal(saved.userId, 42);
  assert.equal(saved.originalName, "cover.png");
  assert.equal(saved.width, 1);
  assert.equal(saved.height, 1);
  assert.equal(saved.contentType, "image/png");
  assert.equal(rows.length, 1);
  assert.equal(uploaded.length, 1);
  assert.match(uploaded[0].key, /^42\/\d{4}\/\d{2}\/[0-9a-f-]+\.png$/);
  assert.equal(uploaded[0].bytes, tinyPng.byteLength);
});

test("media upload rejects spoofed MIME types and cleans OSS objects after D1 failure", async () => {
  const { service, repository, uploaded, deleted } = setup();
  await assert.rejects(() => service.uploadImage({ userId: 42, bytes: tinyPng, originalName: "x.gif", contentType: "image/gif" }),
    /有效的 PNG/);
  repository.insert = async () => { throw new Error("D1 write failed"); };
  await assert.rejects(() => service.uploadImage({ userId: 42, bytes: tinyPng, originalName: "x.png", contentType: "image/png" }),
    /D1 write failed/);
  assert.equal(uploaded.length, 1);
  assert.deepEqual(deleted, [uploaded[0].key]);
});

test("media lists and agent-image pagination stay owner-scoped and tolerate bad generation metadata", async () => {
  const { service, rows } = setup();
  await service.uploadImage({ userId: 42, bytes: tinyPng, originalName: "normal.png", contentType: "image/png" });
  const generated = await service.uploadImage({ userId: 42, bytes: tinyPng, originalName: "chapter.png", contentType: "image/png",
    sourceType: "agent_generated", agentTaskId: 90, generationMeta: JSON.stringify({ title: "Chapter", prompt: "forest", model: "image-test", size: "1024x1024" }) });
  await service.uploadImage({ userId: 7, bytes: tinyPng, originalName: "private.gif", contentType: "image/png" });
  rows.push({ ...generated, id: 99, originalName: "broken.png", generationMeta: "{" });

  const page = await service.agentImages(42, 1, 1);
  assert.equal(page.total, 2);
  assert.equal(page.records.length, 1);
  assert.equal(page.records[0].title, "broken.png");
  assert.equal(page.records[0].prompt, null);
  const next = await service.agentImages(42, 2, 1);
  assert.equal(next.records[0].title, "Chapter");
  assert.equal(next.hasMore, false);
  assert.equal((await service.images(42, "gif", null)).length, 0);
  assert.equal((await service.images(42, "recent", "normal")).length, 1);
  assert.equal((await service.findOwned(7, generated.id)), null);
  assert.equal((await service.listByTask(7, 90)).length, 0);
  assert.equal((await service.findReusableGenerated(42, "Chapter"))?.id, generated.id);
});

test("private media controller protects owner reads and accepts bounded multipart image uploads", async () => {
  const { service } = setup();
  const anonymous = await handleBlogMediaRequest(new Request("https://content/api/blog/media/images"), service);
  assert.equal(anonymous.status, 401);
  const form = new FormData();
  form.set("file", new File([tinyPng], "tiny.png", { type: "image/png" }));
  const upload = await handleBlogMediaRequest(new Request("https://api.dinqor.cn/api/blog/media/images", {
    method: "POST", headers: { "x-user-id": "42" }, body: form,
  }), service, "https://dinqor-content-automation.dinqor.workers.dev/api/public/blog/media");
  assert.equal(upload.status, 200);
  const payload = await upload.json();
  assert.equal(payload.data.width, 1);
  assert.equal(payload.data.url, `https://dinqor-content-automation.dinqor.workers.dev/api/public/blog/media/${payload.data.storedName}`);
  const list = await handleBlogMediaRequest(new Request("https://api.dinqor.cn/api/blog/media/images?scope=recent", {
    headers: { "x-user-id": "42" },
  }), service, "https://dinqor-content-automation.dinqor.workers.dev/api/public/blog/media");
  const listed = await list.json();
  assert.equal(listed.data[0].id, payload.data.id);
  assert.equal(listed.data[0].url, payload.data.url);

  const internal = await handleBlogMediaRequest(new Request("https://content/internal/content/media/find-owned", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: 42, id: payload.data.id }),
  }), service);
  assert.equal((await internal.json()).userId, 42);
  const invalidPage = await handleBlogMediaRequest(new Request("https://content/api/blog/media/images/agent?page=word", {
    headers: { "x-user-id": "42" },
  }), service);
  assert.equal(invalidPage.status, 400);
});

test("public media proxy serves only registered images from the private object store", async () => {
  const { service } = setup();
  const asset = await service.uploadImage({ userId: 42, bytes: tinyPng, originalName: "cover.png", contentType: "image/png" });
  const response = await handleBlogMediaRequest(new Request(`https://content/api/public/blog/media/${asset.storedName}`), service);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), tinyPng);

  const missing = await handleBlogMediaRequest(new Request("https://content/api/public/blog/media/42/2026/10/00000000-0000-0000-0000-000000000000.png"), service);
  assert.equal(missing.status, 404);
  const traversal = await handleBlogMediaRequest(new Request("https://content/api/public/blog/media/..%2Fsecrets.txt"), service);
  assert.equal(traversal.status, 404);
});

test("public media URLs work without the internal service token while other Content routes remain protected", async () => {
  const previousFetch = globalThis.fetch;
  const storedName = "42/2026/10/00000000-0000-0000-0000-000000000001.png";
  const row = {
    id: 1, userId: 42, url: "https://food-cinder.oss-cn-beijing.aliyuncs.com/old.png",
    originalName: "photo.png", storedName, size: tinyPng.byteLength, contentType: "image/png",
    width: 1, height: 1, sourceType: "user_upload", agentTaskId: null, generationMeta: null,
    createdAt: "2026-10-11T00:00:00.000Z",
  };
  const statement = { bind() { return this; }, async first() { return row; } };
  globalThis.fetch = async () => { throw new Error("public image redirect must not download OSS bytes"); };
  try {
    const environment = {
      DB: { prepare() { return statement; }, async batch() { return []; } },
      ALIYUN_OSS_ENDPOINT: "oss-cn-beijing.aliyuncs.com",
      ALIYUN_OSS_REGION: "cn-beijing", CONTENT_MEDIA_OSS_OBJECT_PREFIX: "photos/blog",
      ALIYUN_OSS_BUCKET: "dinqor",
      ALIYUN_OSS_ACCESS_KEY_ID: "test-access-key",
      ALIYUN_OSS_ACCESS_KEY_SECRET: "test-access-secret",
    };
    const response = await worker.fetch(
      new Request(`https://content/api/public/blog/media/${storedName}`),
      environment,
      { waitUntil() {} },
    );
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    const direct = new URL(response.headers.get("location"));
    assert.equal(direct.hostname, "dinqor.oss-cn-beijing.aliyuncs.com");
    assert.equal(direct.pathname, "/photos/blog/" + storedName);
    assert.equal(direct.searchParams.get("x-oss-expires"), "86400");
    assert.match(direct.searchParams.get("x-oss-signature"), /^[0-9a-f]{64}$/);

    const protectedResponse = await worker.fetch(
      new Request("https://content/api/blog/posts"), environment, { waitUntil() {} },
    );
    assert.equal(protectedResponse.status, 401);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("internal Agent image registration stores bytes in Content OSS and compensating delete cleans the object", async () => {
  const { service, rows, uploaded, deleted } = setup();
  const response = await handleBlogMediaRequest(new Request("https://content/internal/content/media/upload-image", {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
      "x-dinqor-user-id": "42",
      "x-dinqor-original-name": "screen%20shot.png",
      "x-dinqor-content-type": "image/png",
    },
    body: tinyPng,
  }), service);
  assert.equal(response.status, 200);
  const asset = await response.json();
  assert.equal(asset.userId, 42);
  assert.equal(asset.originalName, "screen shot.png");
  assert.equal(asset.sourceType, "user_upload");
  assert.equal(uploaded.length, 1);
  assert.equal(rows.length, 1);
  const cleanup = await handleBlogMediaRequest(new Request("https://content/internal/content/media/delete-owned", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId: 42, id: asset.id }),
  }), service);
  assert.deepEqual(await cleanup.json(), { deleted: true });
  assert.equal(rows.length, 0);
  assert.deepEqual(deleted, [uploaded[0].key]);
});

test("internal Agent generated-image contract decodes metadata and records the image in the Content gallery", async () => {
  const { service, rows } = setup();
  const generationMeta = JSON.stringify({ title: "D1 图解", prompt: "用简洁图示解释 D1" });
  const response = await handleBlogMediaRequest(new Request("https://content/internal/content/media/record-generated", {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
      "x-dinqor-user-id": "42",
      "x-dinqor-original-name": encodeURIComponent("agent-image.png"),
      "x-dinqor-content-type": "image/png",
      "x-dinqor-generation-meta": encodeURIComponent(generationMeta),
    },
    body: tinyPng,
  }), service, "https://dinqor-content-automation.dinqor.workers.dev/api/public/blog/media");
  assert.equal(response.status, 200);
  const asset = await response.json();
  assert.equal(asset.sourceType, "agent_generated");
  assert.equal(asset.url, `https://dinqor-content-automation.dinqor.workers.dev/api/public/blog/media/${asset.storedName}`);
  assert.deepEqual(JSON.parse(asset.generationMeta), JSON.parse(generationMeta));
  assert.equal(rows.length, 1);
  const page = await handleBlogMediaRequest(new Request("https://content/api/blog/media/images/agent?page=1&size=24", {
    headers: { "x-user-id": "42" },
  }), service, "https://dinqor-content-automation.dinqor.workers.dev/api/public/blog/media");
  const images = await page.json();
  assert.equal(images.data.records[0].url, asset.url);
  assert.equal(Object.hasOwn(images.data.records[0], "storedName"), false);
});


test("Content image PUT retries the same bytes once and stops on permanent failures", async () => {
  const env = {
    ALIYUN_OSS_ENDPOINT: "oss-cn-beijing.aliyuncs.com", ALIYUN_OSS_BUCKET: "test-bucket",
    ALIYUN_OSS_ACCESS_KEY_ID: "test-key", ALIYUN_OSS_ACCESS_KEY_SECRET: "test-secret",
    CONTENT_MEDIA_PUBLIC_BASE_URL: "https://media.example/",
  };
  for (const failure of ["timeout", 503, 403, "network"]) {
    const calls = [];
    mock.method(globalThis, "fetch", async (url, init) => {
      calls.push({ url: String(url), bytes: [...new Uint8Array(init.body)], signal: init.signal });
      if (failure === "network") throw new TypeError("network failed");
      if (calls.length === 1 && failure === "timeout") throw new DOMException("timeout", "TimeoutError");
      return new Response(null, { status: calls.length === 1 && typeof failure === "number" ? failure : 200 });
    });
    const mapper = new OssBlogMediaMapper(env, async () => {});
    const result = mapper.upload("42/retry.png", new Uint8Array([1, 2]), "image/png");
    if (failure === 403 || failure === "network") {
      await assert.rejects(result, /upload failed|storage is unavailable/);
      assert.equal(calls.length, failure === 403 ? 1 : 2);
    } else {
      await result;
      assert.equal(calls.length, 2);
      assert.equal(calls[0].url, calls[1].url);
      assert.deepEqual(calls[0].bytes, calls[1].bytes);
      assert.notEqual(calls[0].signal, calls[1].signal);
    }
  }
});


test("Content cleanup locates legacy objects with a bounded signed GET before deleting", async () => {
  const calls=[];
  mock.method(globalThis,"fetch",async (input,init)=>{
    const url=new URL(input),headers=new Headers(init.headers);
    calls.push({host:url.hostname,method:init.method,range:headers.get("range")});
    assert.match(headers.get("authorization"), /^OSS4-HMAC-SHA256 /);
    return new Response(null,{status:url.hostname.startsWith("current.") ? 404 : 200});
  });
  const mapper=new OssBlogMediaMapper({
    ALIYUN_OSS_ENDPOINT:"oss-cn-beijing.aliyuncs.com",ALIYUN_OSS_BUCKET:"current",
    ALIYUN_OSS_LEGACY_BUCKET:"legacy",ALIYUN_OSS_ACCESS_KEY_ID:"test-key",ALIYUN_OSS_ACCESS_KEY_SECRET:"test-secret",
  });
  await mapper.delete("42/test.png");
  assert.deepEqual(calls,[
    {host:"current.oss-cn-beijing.aliyuncs.com",method:"GET",range:"bytes=0-0"},
    {host:"legacy.oss-cn-beijing.aliyuncs.com",method:"GET",range:"bytes=0-0"},
    {host:"legacy.oss-cn-beijing.aliyuncs.com",method:"DELETE",range:null},
  ]);
});


test("generated media responses return direct signed OSS URLs without persisting expiring links", async () => {
  const { service, storage, rows } = setup();
  let signed = 0;
  storage.signedUrl = async key => { signed++; return "https://images.oss-cn-beijing.aliyuncs.com/photos/blog/" + key + "?x-oss-signature=test"; };
  const response = await handleBlogMediaRequest(new Request("https://content.example/internal/content/media/record-generated", {
    method: "POST", headers: { "x-dinqor-user-id": "42", "x-dinqor-content-type": "image/png" }, body: tinyPng,
  }), service, "https://api.example/api/public/blog/media");
  assert.equal(response.status, 200);
  const image = await response.json();
  assert.match(image.url, /^https:\/\/images\.oss-cn-beijing\.aliyuncs\.com\/photos\/blog\//);
  assert.equal(rows[0].url.includes("x-oss-signature"), false);
  const listing = await handleBlogMediaRequest(new Request("https://content.example/api/blog/media/images/agent", {headers:{"x-user-id":"42"}}), service);
  assert.match((await listing.json()).data.records[0].url, /x-oss-signature=test/);
  assert.equal(signed, 2);
});


test("legacy public image links redirect to OSS without reading bytes and reject missing assets", async () => {
  const { service, storage } = setup();
  const asset = await service.uploadImage({ userId: 42, bytes: tinyPng, contentType: "image/png" });
  storage.signedUrl = async key => "https://images.oss-cn-beijing.aliyuncs.com/photos/blog/" + key + "?signature=test";
  const download = await handleBlogMediaRequest(new Request("https://api.example/api/public/blog/media/" + asset.storedName + "?download=1"), service);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("access-control-allow-origin"), "*");
  assert.equal(download.headers.get("content-disposition"), "attachment");
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), new Uint8Array(tinyPng));
  storage.read = async () => { throw new Error("must not download image bytes"); };
  const response = await handleBlogMediaRequest(new Request("https://api.example/api/public/blog/media/" + asset.storedName), service);
  assert.equal(response.status, 302);
  assert.match(response.headers.get("location"), /^https:\/\/images\.oss-cn-beijing/);
  assert.equal(response.headers.get("cache-control"), "private, max-age=600");
  const missing = await handleBlogMediaRequest(new Request("https://api.example/api/public/blog/media/42/2026/11/00000000-0000-0000-0000-000000000000.png"), service);
  assert.equal(missing.status, 404);
});

test("media images endpoint supports pagination and validates page parameters", async () => {
  const { service } = setup();
  for (let i = 1; i <= 5; i++) {
    await service.uploadImage({ userId: 42, bytes: tinyPng, originalName: `photo-${i}.png`, contentType: "image/png" });
  }
  const page1Response = await handleBlogMediaRequest(
    new Request("https://api.dinqor.cn/api/blog/media/images?page=1&size=2", { headers: { "x-user-id": "42" } }),
    service,
    "https://api.dinqor.cn/api/public/blog/media",
  );
  assert.equal(page1Response.status, 200);
  const page1 = (await page1Response.json()).data;
  assert.equal(page1.total, 5);
  assert.equal(page1.current, 1);
  assert.equal(page1.pages, 3);
  assert.equal(page1.size, 2);
  assert.equal(page1.hasMore, true);
  assert.deepEqual(page1.records.map((item) => item.originalName), ["photo-5.png", "photo-4.png"]);

  const page3Response = await handleBlogMediaRequest(
    new Request("https://api.dinqor.cn/api/blog/media/images?page=3&size=2", { headers: { "x-user-id": "42" } }),
    service,
    "https://api.dinqor.cn/api/public/blog/media",
  );
  const page3 = (await page3Response.json()).data;
  assert.equal(page3.hasMore, false);
  assert.deepEqual(page3.records.map((item) => item.originalName), ["photo-1.png"]);

  const badPage = await handleBlogMediaRequest(
    new Request("https://api.dinqor.cn/api/blog/media/images?page=abc&size=24", { headers: { "x-user-id": "42" } }),
    service,
  );
  assert.equal(badPage.status, 400);
});

test("media list bounds concurrent signing requests and falls back to proxy URL on per-item failure", async () => {
  const { service, storage } = setup();
  const uploaded = [];
  for (let i = 1; i <= 8; i++) {
    uploaded.push(await service.uploadImage({ userId: 42, bytes: tinyPng, originalName: `img-${i}.png`, contentType: "image/png" }));
  }
  const brokenKey = uploaded[2].storedName;
  let inFlight = 0;
  let maxInFlight = 0;
  storage.signedUrl = async (key) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 10));
    inFlight--;
    if (key === brokenKey) {
      const error = new Error("Storage center request failed");
      error.status = 404;
      throw error;
    }
    return `https://images.oss-cn-beijing.aliyuncs.com/photos/blog/${key}?signature=ok`;
  };

  const response = await handleBlogMediaRequest(
    new Request("https://api.dinqor.cn/api/blog/media/images?page=1&size=8", { headers: { "x-user-id": "42" } }),
    service,
    "https://api.dinqor.cn/api/public/blog/media",
  );
  assert.equal(response.status, 200);
  assert.ok(maxInFlight <= 3, `expected max concurrency <= 3, got ${maxInFlight}`);
  const { records } = (await response.json()).data;
  assert.equal(records.length, 8);
  const broken = records.find((item) => item.storedName === brokenKey);
  assert.equal(broken.url, `https://api.dinqor.cn/api/public/blog/media/${brokenKey}`);
  const healthy = records.find((item) => item.storedName !== brokenKey);
  assert.match(healthy.url, /signature=ok$/);
  assert.equal(healthy.publicUrl, `https://api.dinqor.cn/api/public/blog/media/${healthy.storedName}`);
});

test("createPrivateOssMediaSigner refreshes both bare and expired-signed private OSS URLs in cover and post content", async () => {
  const signer = createPrivateOssMediaSigner(
    {
      ALIYUN_OSS_ACCESS_KEY_ID: "LTAI5tTestKey",
      ALIYUN_OSS_ACCESS_KEY_SECRET: "test-oss-secret",
      ALIYUN_OSS_ENDPOINT: "oss-cn-beijing.aliyuncs.com",
      ALIYUN_OSS_BUCKET: "dinqor",
      ALIYUN_OSS_REGION: "cn-beijing",
    },
    () => new Date("2026-12-09T02:00:00.000Z"),
  );

  const expiredSigned =
    "https://dinqor.oss-cn-beijing.aliyuncs.com/photos/agent/1/2026/12/old.png"
    + "?x-oss-additional-headers=host&x-oss-credential=LTAI5tOld%2F20261201%2Fcn-beijing%2Foss%2Faliyun_v4_request"
    + "&x-oss-date=20261201T000000Z&x-oss-expires=86400&x-oss-signature-version=OSS4-HMAC-SHA256&x-oss-signature=expired000";
  const refreshedCover = await signer.signUrl(expiredSigned);
  const parsedCover = new URL(refreshedCover);
  assert.equal(parsedCover.searchParams.get("x-oss-date"), "20261209T020000Z");
  assert.notEqual(parsedCover.searchParams.get("x-oss-signature"), "expired000");

  const markdown = [
    "![过期图](" + expiredSigned + ")",
    "![裸链接](https://dinqor.oss-cn-beijing.aliyuncs.com/photos/agent/1/2026/12/raw.png)",
    "![永久代理](https://api.dinqor.cn/api/public/blog/media/1/2026/12/proxy.png)",
    "![外部图](https://cdn.example.com/keep.png)",
  ].join("\n\n");
  const refreshedContent = await signer.signContent(markdown);
  assert.doesNotMatch(refreshedContent, /expired000/);
  assert.doesNotMatch(refreshedContent, /20261201T000000Z/);
  assert.match(refreshedContent, /raw\.png\?[^)\s]*x-oss-date=20261209T020000Z/);
  assert.match(refreshedContent, /https:\/\/api\.dinqor\.cn\/api\/public\/blog\/media\/1\/2026\/12\/proxy\.png/);
  assert.match(refreshedContent, /https:\/\/cdn\.example\.com\/keep\.png/);
});

test("record-generated deduplicates retries by idempotency key and recovers from orphaned storage 409", async () => {
  const { service, rows, uploaded, storage } = setup();
  const idempotencyKey = "8d74084c-62a5-489b-9591-9979fb858daf";
  const headers = {
    "content-type": "application/octet-stream",
    "x-dinqor-user-id": "42",
    "x-dinqor-original-name": encodeURIComponent("agent-image.png"),
    "x-dinqor-content-type": "image/png",
    "x-dinqor-idempotency-key": idempotencyKey,
    "x-dinqor-idempotency-month": "2026/12",
  };
  const first = await handleBlogMediaRequest(new Request("https://content/internal/content/media/record-generated", {
    method: "POST", headers: { ...headers, "x-dinqor-retry-attempt": "1" }, body: tinyPng,
  }), service, "https://api.example/api/public/blog/media");
  assert.equal(first.status, 200);
  const firstAsset = await first.json();
  assert.equal(firstAsset.storedName, `42/2026/12/${idempotencyKey}.png`);
  assert.equal(uploaded.length, 1);
  assert.equal(rows.length, 1);

  const retry = await handleBlogMediaRequest(new Request("https://content/internal/content/media/record-generated", {
    method: "POST", headers: { ...headers, "x-dinqor-retry-attempt": "2" }, body: tinyPng,
  }), service, "https://api.example/api/public/blog/media");
  assert.equal(retry.status, 200);
  const retryAsset = await retry.json();
  assert.equal(retryAsset.id, firstAsset.id);
  assert.equal(uploaded.length, 1);
  assert.equal(rows.length, 1);

  const conflictOwner = await handleBlogMediaRequest(new Request("https://content/internal/content/media/record-generated", {
    method: "POST", headers: { ...headers, "x-dinqor-user-id": "99" }, body: tinyPng,
  }), service);
  // Different user produces a different user-prefixed objectKey (99/2026/12/...), whereas mismatched bytes for same user conflicts:
  assert.equal(conflictOwner.status, 200);
  const paddedPng = new Uint8Array([...tinyPng, 0]);
  const conflictSize = await handleBlogMediaRequest(new Request("https://content/internal/content/media/record-generated", {
    method: "POST", headers, body: paddedPng,
  }), service);
  assert.equal(conflictSize.status, 409);

  // Orphaned pending upload in storage-service (409 without D1 row) allocates a fresh object key and succeeds.
  const orphanKey = "11111111-2222-3333-4444-555555555555";
  const baseUpload = storage.upload;
  let seenKeys = [];
  storage.upload = async (key, bytes, type) => {
    seenKeys.push(key);
    if (key.endsWith(`${orphanKey}.png`)) {
      const err = new Error("Upload pending reconciliation");
      err.status = 409;
      throw err;
    }
    return baseUpload(key, bytes, type);
  };
  const recovered = await service.uploadImage({
    userId: 42, bytes: tinyPng, originalName: "recovered.png", contentType: "image/png",
    sourceType: "agent_generated", idempotencyKey: orphanKey, idempotencyMonth: "2026/12", retryAttempt: 2,
  });
  assert.equal(seenKeys.length, 2);
  assert.equal(seenKeys[0], `42/2026/12/${orphanKey}.png`);
  assert.notEqual(recovered.storedName, `42/2026/12/${orphanKey}.png`);
});

test("writeStorageObject queues and retries 429 Storage busy responses before succeeding", async () => {
  const { writeStorageObject } = await import("@dinqor/worker-runtime/object-storage");
  let attempts = 0;
  const pauses = [];
  mock.method(globalThis, "fetch", async () => {
    attempts++;
    if (attempts < 3) return Response.json({ code: 429, message: "Storage busy", data: null }, { status: 429 });
    return Response.json({ code: 200, message: "success", data: { id: "ok" } }, { status: 200 });
  });
  await writeStorageObject(
    { STORAGE_SERVICE_URL: "https://storage.example", STORAGE_SERVICE_TOKEN: "token", STORAGE_SERVICE_ENABLED: "true" },
    "agent.image",
    "42/2026/12/test.png",
    tinyPng,
    "image/png",
    "42",
    async (ms) => { pauses.push(ms); },
  );
  assert.equal(attempts, 3);
  assert.equal(pauses.length, 2);
});
