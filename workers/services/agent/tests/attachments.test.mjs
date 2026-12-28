import assert from "node:assert/strict";
import test, { afterEach, mock } from "node:test";
import { AgentAttachmentService } from "../.test-build/services/agent-attachment-service.js";
import { handleAgentOssSmokeTestRequest } from "../.test-build/controllers/agent-oss-smoke-test-controller.js";
import { handleAgentAttachmentSmokeTestRequest } from "../.test-build/controllers/agent-attachment-smoke-test-controller.js";
import { handleAgentAttachmentRequest } from "../.test-build/controllers/agent-attachment-controller.js";
import { OssAgentAttachmentStorageMapper } from "../.test-build/mappers/oss-agent-attachment-storage-mapper.js";
import { AgentRunService } from "../.test-build/services/agent-run-service.js";
import { ContentAgentMediaMapper } from "../.test-build/mappers/content-agent-media-mapper.js";

afterEach(() => mock.restoreAll());

function attachmentHarness(mediaAssets, storageOverrides = {}) {
  const rows = new Map();
  const written = [];
  const removed = [];
  let nextId = 1;
  const service = new AgentAttachmentService({
    async create(input) {
      const row = { ...input, id: nextId++, createdAt: "2026-10-10T00:00:00.000Z" };
      rows.set(row.id, row);
      return row;
    },
    async findOwned(userId, id) {
      const row = rows.get(id);
      return row?.userId === userId ? row : null;
    },
    async findOwnedMany(userId, ids) {
      return ids.flatMap((id) => {
        const row = rows.get(id);
        return row?.userId === userId ? [row] : [];
      });
    },
  }, {
    ...storageOverrides,
    async write(key, bytes, type) { written.push({ key, bytes: [...bytes], type }); },
    async delete(key) { removed.push(key); },
    async signedReadUrl(key) { return `https://oss.example/${key}?signed=short-lived`; },
  }, mediaAssets);
  return { service, rows, written, removed };
}

test("Agent uploads bounded allowed files to OSS and returns owner-bound metadata", async () => {
  const { service, rows, written } = attachmentHarness();
  const uploaded = await service.upload(42, {
    name: "screen shot.png", type: "image/png", size: 4, bytes: new Uint8Array([1, 2, 3, 4]),
  });

  assert.equal(uploaded.id, 1);
  assert.equal(uploaded.name, "screen shot.png");
  assert.equal(uploaded.contentType, "image/png");
  assert.match(uploaded.url, /^https:\/\/oss\.example\/42\/[0-9a-f-]+\.png\?signed=short-lived$/);
  assert.equal(rows.get(uploaded.id).userId, 42);
  assert.equal(written[0].type, "image/png");
  assert.deepEqual(written[0].bytes, [1, 2, 3, 4]);
  assert.doesNotMatch(JSON.stringify(rows.get(uploaded.id)), /AQIDBA/);
});

test("Agent image uploads register a Content-owned media asset and persist its owner reference", async () => {
  const calls = [];
  const mediaAssets = {
    async uploadImage(...args) { calls.push(["upload", ...args]); return { id: 73, url: "https://media.example/cover.png" }; },
    async deleteAsset(...args) { calls.push(["delete", ...args]); },
  };
  const { service, rows, written } = attachmentHarness(mediaAssets);
  const image = await service.upload(42, {
    name: "cover.png", type: "image/png", size: 4, bytes: new Uint8Array([1, 2, 3, 4]),
  });
  assert.equal(written.length, 0);
  assert.equal(image.url, "https://media.example/cover.png");
  assert.equal(rows.get(image.id).objectKey, "content-media/73");
  mediaAssets.findOwned = async (userId, id) => {
    assert.equal(userId, 42); assert.equal(id, 73);
    return { id, url: "https://media.example/refreshed.png" };
  };
  assert.equal((await service.resolveOwned(42, [image.id]))[0].url, "https://media.example/refreshed.png");
  await assert.rejects(service.resolveOwned(99, [image.id]), /不属于当前用户/);
  assert.equal(image.mediaAssetId, 73);
  assert.equal(rows.get(image.id).mediaAssetId, 73);
  assert.deepEqual(calls[0], ["upload", 42, "cover.png", "image/png", new Uint8Array([1, 2, 3, 4])]);
});

test("Agent validates attachment type, size and owner before a model turn", async () => {
  const { service } = attachmentHarness();
  await assert.rejects(service.upload(42, {
    name: "malware.exe", type: "application/octet-stream", size: 1, bytes: new Uint8Array([1]),
  }), /暂不支持/);
  await assert.rejects(service.upload(42, {
    name: "big.pdf", type: "application/pdf", size: 20 * 1024 * 1024 + 1,
    bytes: new Uint8Array(20 * 1024 * 1024 + 1),
  }), /不能超过20MB/);
  const owned = await service.upload(42, {
    name: "doc.pdf", type: "application/pdf", size: 2, bytes: new Uint8Array([7, 8]),
  });
  assert.equal((await service.resolveOwned(42, [{ id: owned.id, url: "https://attacker.invalid" }]))[0].url,
    owned.url);
  await assert.rejects(service.resolveOwned(99, [{ id: owned.id }]), /不属于当前用户/);
  await assert.rejects(service.resolveOwned(42, [{ id: "1" }]), /附件信息无效/);
});

test("Agent attachment controller parses one authenticated multipart file", async () => {
  const form = new FormData();
  form.set("file", new File([new Uint8Array([3, 4])], "notes.txt", { type: "text/plain" }));
  const request = new Request("https://agent.test/api/agent/conversations/attachments", {
    method: "POST", body: form,
  });
  const response = await handleAgentAttachmentRequest(request, {
    async upload(userId, file) {
      assert.equal(userId, 42);
      assert.equal(file.name, "notes.txt");
      assert.equal(file.type, "text/plain");
      assert.deepEqual([...file.bytes], [3, 4]);
      return { id: 9, url: "https://oss.example/signed", name: file.name, contentType: file.type, size: file.size };
    },
  }, async () => 42);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, {
    id: 9, url: "https://oss.example/signed", name: "notes.txt", contentType: "text/plain", size: 2,
  });
});

test("Agent storage creates an expiring OSS V4 GET URL", async () => {
  const storage = new OssAgentAttachmentStorageMapper({
    ALIYUN_OSS_ENDPOINT: "https://oss-cn-hangzhou.aliyuncs.com",
    ALIYUN_OSS_BUCKET: "dinqor-attachments",
    ALIYUN_OSS_REGION: "cn-hangzhou",
    ALIYUN_OSS_ACCESS_KEY_ID: "test-access-key",
    ALIYUN_OSS_ACCESS_KEY_SECRET: "test-access-secret",
  });
  const url = new URL(await storage.signedReadUrl("42/notes.pdf"));
  assert.equal(url.hostname, "dinqor-attachments.oss-cn-hangzhou.aliyuncs.com");
  assert.equal(url.pathname, "/agent-attachments/42/notes.pdf");
  assert.equal(url.searchParams.get("x-oss-expires"), "600");
  assert.equal(url.searchParams.get("x-oss-signature-version"), "OSS4-HMAC-SHA256");
  assert.match(url.searchParams.get("x-oss-signature") ?? "", /^[a-f0-9]{64}$/);
});

test("Agent attachment reads fall back to the old bucket using a signed one-byte GET probe", async () => {
  const calls = [];
  mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    calls.push({ host: url.hostname, method: init.method, range: new Headers(init.headers).get("range") });
    assert.match(url.searchParams.get("x-oss-signature") ?? "", /^[a-f0-9]{64}$/);
    return new Response(null, { status: url.hostname.startsWith("dinqor.") ? 404 : 200 });
  });
  const storage = new OssAgentAttachmentStorageMapper({
    ALIYUN_OSS_ENDPOINT: "oss-cn-beijing.aliyuncs.com",
    ALIYUN_OSS_BUCKET: "dinqor",
    ALIYUN_OSS_LEGACY_BUCKET: "food-cinder",
    ALIYUN_OSS_ACCESS_KEY_ID: "test-access-key",
    ALIYUN_OSS_ACCESS_KEY_SECRET: "test-access-secret",
  });
  const url = new URL(await storage.signedReadUrl("42/notes.pdf"));
  assert.equal(url.hostname, "food-cinder.oss-cn-beijing.aliyuncs.com");
  assert.deepEqual(calls, [
    { host: "dinqor.oss-cn-beijing.aliyuncs.com", method: "GET", range: "bytes=0-0" },
    { host: "food-cinder.oss-cn-beijing.aliyuncs.com", method: "GET", range: "bytes=0-0" },
  ]);
});

test("fresh uploads sign the current bucket without a GET probe even with a legacy bucket", async () => {
  const methods = [];
  const rows = [];
  mock.method(globalThis, "fetch", async (url, init) => {
    methods.push(init.method);
    assert.equal(init.method, "PUT", "new uploads must not probe or delete the saved object");
    assert.equal(new URL(url).hostname, "current.oss-cn-beijing.aliyuncs.com");
    return new Response(null, { status: 200 });
  });
  const storage = new OssAgentAttachmentStorageMapper({
    ALIYUN_OSS_ENDPOINT: "oss-cn-beijing.aliyuncs.com", ALIYUN_OSS_BUCKET: "current", ALIYUN_OSS_LEGACY_BUCKET: "legacy",
    ALIYUN_OSS_ACCESS_KEY_ID: "test-key", ALIYUN_OSS_ACCESS_KEY_SECRET: "test-secret",
  });
  const attachments = new AgentAttachmentService({ async create(input) {
    const row = { ...input, id: 1 }; rows.push(row); return row;
  } }, storage);
  const file = await attachments.upload(42, { name: "essay.pdf", type: "application/pdf", size: 1, bytes: new Uint8Array([1]) });
  assert.equal(file.id, 1);
  assert.equal(new URL(file.url).hostname, "current.oss-cn-beijing.aliyuncs.com");
  assert.match(new URL(file.url).searchParams.get("x-oss-signature"), /^[a-f0-9]{64}$/);
  assert.equal(rows.length, 1);
  assert.deepEqual(methods, ["PUT"]);
});

test("Agent OSS existence probe failures log safe response diagnostics", async () => {
  mock.method(globalThis, "fetch", async () => new Response("<Error><Code>SignatureDoesNotMatch</Code></Error>", {
    status: 403,
    headers: {
      "x-oss-ec": "SignatureDoesNotMatch",
      "x-oss-request-id": "request_123",
    },
  }));
  const log = mock.method(console, "error", () => {});
  const storage = new OssAgentAttachmentStorageMapper({
    ALIYUN_OSS_ENDPOINT: "oss-cn-beijing.aliyuncs.com",
    ALIYUN_OSS_BUCKET: "dinqor",
    ALIYUN_OSS_LEGACY_BUCKET: "food-cinder",
    ALIYUN_OSS_ACCESS_KEY_ID: "test-access-key",
    ALIYUN_OSS_ACCESS_KEY_SECRET: "test-access-secret",
  });

  await assert.rejects(storage.signedReadUrl("42/notes.pdf"), /Agent attachment fetch failed/);
  assert.deepEqual(log.mock.calls[0].arguments, ["Agent attachment OSS existence probe rejected", {
    bucket: "dinqor",
    status: 403,
    errorCode: "SignatureDoesNotMatch",
    requestId: "request_123",
  }]);
});

test("Agent OSS PUT failures log safe response diagnostics", async () => {
  mock.method(globalThis, "fetch", async () => new Response(
    "<Error><Code>AccessDenied</Code><RequestId>request_403</RequestId></Error>",
    { status: 403, headers: { "x-oss-request-id": "request_403" } },
  ));
  const log = mock.method(console, "error", () => {});
  const storage = new OssAgentAttachmentStorageMapper({
    ALIYUN_OSS_ENDPOINT: "oss-cn-beijing.aliyuncs.com",
    ALIYUN_OSS_BUCKET: "dinqor",
    ALIYUN_OSS_ACCESS_KEY_ID: "test-access-key",
    ALIYUN_OSS_ACCESS_KEY_SECRET: "test-access-secret",
  });

  await assert.rejects(storage.write("42/notes.pdf", new Uint8Array([1, 2]), "application/pdf"), /upload failed/);
  assert.deepEqual(log.mock.calls[0].arguments, ["Agent attachment OSS PUT rejected", {
    status: 403,
    errorCode: "AccessDenied",
    requestId: "request_403",
  }]);
});

test("Agent attachment upload failures record the failing stage without logging file data", async () => {
  const removed = [];
  const log = mock.method(console, "error", () => {});
  const service = new AgentAttachmentService({
    async create() { throw new Error("must not reach metadata"); },
    async findOwned() { return null; },
    async findOwnedMany() { return []; },
  }, {
    async write() { throw new Error("storage unavailable"); },
    async delete(key) { removed.push(key); },
    async signedReadUrl() { return "https://oss.example/signed"; },
  });

  await assert.rejects(service.upload(42, {
    name: "notes.pdf", type: "application/pdf", size: 2, bytes: new Uint8Array([1, 2]),
  }), /storage unavailable/);
  assert.deepEqual(log.mock.calls[0].arguments, ["Agent attachment upload failed", {
    stage: "oss-write",
    error: "Error",
  }]);
  assert.deepEqual(removed, []);
});

test("unauthenticated Agent OSS smoke route verifies PUT and HEAD with a fixed object", async () => {
  const calls = [];
  mock.method(globalThis, "fetch", async (input, init) => {
    calls.push({ url: String(input), method: init.method, body: init.body });
    assert.equal(String(input), "https://dinqor.oss-cn-beijing.aliyuncs.com/agent-attachments/diagnostics/agent-oss-smoke-test.txt");
    assert.match(init.headers.get("authorization"), /^OSS4-HMAC-SHA256 Credential=test-access-key\//);
    return new Response(null, {
      status: 200,
      headers: { "x-oss-request-id": `${init.method.toLowerCase()}-request` },
    });
  });
  const response = await handleAgentOssSmokeTestRequest(
    new Request("https://agent.test/__ops/oss-smoke-test", { method: "POST" }),
    {
      AGENT_OSS_SMOKE_TEST_ENABLED: "true",
      ALIYUN_OSS_ENDPOINT: "oss-cn-beijing.aliyuncs.com",
      ALIYUN_OSS_BUCKET: "dinqor",
      ALIYUN_OSS_REGION: "cn-beijing",
      ALIYUN_OSS_ACCESS_KEY_ID: "test-access-key",
      ALIYUN_OSS_ACCESS_KEY_SECRET: "test-access-secret",
    },
  );
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, {
    uploaded: true,
    headVerified: true,
    objectKey: "agent-attachments/diagnostics/agent-oss-smoke-test.txt",
    putStatus: 200,
    putRequestId: "put-request",
    headStatus: 200,
    headRequestId: "head-request",
  });
  assert.deepEqual(calls.map(({ method }) => method), ["PUT", "HEAD"]);
});

test("Agent OSS smoke route is disabled unless explicitly enabled", async () => {
  mock.method(globalThis, "fetch", async () => { throw new Error("OSS should not be called"); });
  const log = mock.method(console, "warn", () => {});
  const response = await handleAgentOssSmokeTestRequest(
    new Request("https://agent.test/__ops/oss-smoke-test", { method: "POST" }),
    { AGENT_OSS_SMOKE_TEST_ENABLED: "false" },
  );
  assert.equal(response.status, 404);
  assert.deepEqual((await response.json()).data, null);
  assert.deepEqual(log.mock.calls[0].arguments, ["agent.oss-smoke-test.disabled", { configured: "false" }]);
});

test("Agent attachment smoke route is disabled unless explicitly enabled", async () => {
  const response = await handleAgentAttachmentSmokeTestRequest(
    new Request("https://agent.test/__ops/attachment-smoke-test", { method: "POST" }),
    { AGENT_OSS_SMOKE_TEST_ENABLED: "false" },
  );
  assert.equal(response.status, 404);
  assert.deepEqual((await response.json()).data, null);
});

test("Agent media mapper uploads bytes across the Content HTTPS contract and supports compensation", async () => {
  const calls = [];
  mock.method(globalThis, "fetch", async (input, init) => {
    calls.push({ url: new URL(input), init });
    const path = new URL(input).pathname;
    if (path.endsWith("/record-generated")) return Response.json({ id: 92, url: "https://cdn.example/92.png", width: 1, height: 1, contentType: "image/png" });
    if (path.endsWith("/find-owned")) return Response.json({ id: 93, url: "https://cdn.example/93.png", originalName: "asset.png", size: 20, width: 1, height: 1, contentType: "image/png" });
    return Response.json({ id: 91, url: "https://cdn.example/91.png" });
  });
  const mapper = new ContentAgentMediaMapper({
    CONTENT_AUTOMATION_SERVICE_URL: "https://content.example/base",
    CONTENT_AUTOMATION_SERVICE_TOKEN: "service-token",
  });
  const saved = await mapper.uploadImage(42, "cover image.png", "image/png", new Uint8Array([1, 2, 3]));
  assert.deepEqual(saved, { id: 91, url: "https://cdn.example/91.png" });
  assert.equal(calls[0].url.pathname, "/internal/content/media/upload-image");
  assert.equal(calls[0].init.headers["x-dinqor-service-token"], "service-token");
  assert.equal(calls[0].init.headers["x-dinqor-user-id"], "42");
  assert.equal(calls[0].init.headers["x-dinqor-original-name"], "cover%20image.png");
  assert.deepEqual([...new Uint8Array(calls[0].init.body)], [1, 2, 3]);
  await mapper.deleteAsset(42, 91);
  assert.equal(calls[1].url.pathname, "/internal/content/media/delete-owned");
  assert.deepEqual(JSON.parse(calls[1].init.body), { userId: 42, id: 91 });
  const meta = JSON.stringify({ title: "图解", prompt: "生成示意图" });
  const generated = await mapper.recordGenerated(42, "agent-image.png", "image/png", new Uint8Array([4, 5]), meta);
  assert.deepEqual(generated, { id: 92, url: "https://cdn.example/92.png", width: 1, height: 1, contentType: "image/png" });
  assert.equal(calls[2].url.pathname, "/internal/content/media/record-generated");
  assert.equal(calls[2].init.headers["x-dinqor-original-name"], "agent-image.png");
  assert.equal(calls[2].init.headers["x-dinqor-generation-meta"], encodeURIComponent(meta));
  assert.deepEqual([...new Uint8Array(calls[2].init.body)], [4, 5]);
  const ownedAsset = await mapper.findOwned(42, 93);
  assert.equal(calls[3].url.pathname, "/internal/content/media/find-owned");
  assert.deepEqual(JSON.parse(calls[3].init.body), { userId: 42, id: 93 });
  assert.equal(ownedAsset.originalName, "asset.png");
});

function runHarness(apiStyle, attachmentService, historySnapshot) {
  const state = { status: "ready", messages: [] };
  const repository = {
    async findOwnedConversation(userId, conversationId) {
      return userId === 42 && conversationId === 7
        ? { id: 7, userId: 42, status: state.status, runVersion: 1 } : null;
    },
    async claimTurn(_userId, _conversationId, content, attachments) {
      state.status = "running";
      state.messages = [{ id: 1, role: "user", content, attachmentsJson: JSON.stringify(attachments) }];
      return 1;
    },
    async recentMessages() { return state.messages.length ? state.messages : historySnapshot; },
    async appendEvent() { return 1; },
    async finishTurn() { state.status = "ready"; return { answerEventId: 2, completeEventId: 3 }; },
    async failTurn() { state.status = "failed"; return 4; },
    async isCancellationRequested() { return false; },
    async cancelTurn() { return null; },
    async listEventsAfter() { return []; },
  };
  const service = new AgentRunService(repository, {
    async candidates() {
      return { managed: true, endpoints: [{ providerId: 1, baseUrl: "https://models.example/v1",
        apiKey: "test", model: "attachment-model", apiStyle }] };
    },
  }, { async ensureAvailable() { return true; }, async chargeTokens() {} }, undefined, undefined, undefined,
  attachmentService);
  return { service, state };
}

test("Agent sends owned images and files as Responses API content blocks", async () => {
  const { service: attachments } = attachmentHarness();
  const image = await attachments.upload(42, {
    name: "photo.jpg", type: "image/jpeg", size: 1, bytes: new Uint8Array([1]),
  });
  const file = await attachments.upload(42, {
    name: "notes.pdf", type: "application/pdf", size: 1, bytes: new Uint8Array([2]),
  });
  const { service } = runHarness("RESPONSES", attachments, []);
  let requestBody;
  mock.method(globalThis, "fetch", async (_input, init) => {
    requestBody = JSON.parse(init.body);
    return new Response('data: {"type":"response.output_text.delta","delta":"Read"}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } });
  });

  const runVersion = await service.claimTurn(42, 7, "Summarize these", [image, file]);
  await service.executeTurn(42, 7, runVersion, () => {});
  const blocks = requestBody.input.at(-1).content;
  assert.deepEqual(blocks.map((block) => block.type), ["input_text", "input_image", "input_file"]);
  assert.equal(blocks[1].image_url, image.url);
  assert.equal(blocks[1].detail,"auto");
  assert.equal(service.responsesContent("preview",[image],true,[image.id])[1].detail,"low");
  assert.equal(blocks[2].file_url, file.url);
});

test("Chat Completions sends images and leaves unsupported document blocks out", async () => {
  const { service: attachments } = attachmentHarness();
  const image = await attachments.upload(42, {
    name: "photo.jpg", type: "image/jpeg", size: 1, bytes: new Uint8Array([1]),
  });
  const file = await attachments.upload(42, {
    name: "notes.pdf", type: "application/pdf", size: 1, bytes: new Uint8Array([2]),
  });
  const { service } = runHarness("CHAT_COMPLETIONS", attachments, []);
  let requestBody;
  mock.method(globalThis, "fetch", async (_input, init) => {
    requestBody = JSON.parse(init.body);
    return new Response('data: {"choices":[{"delta":{"content":"Read"}}]}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } });
  });

  const runVersion = await service.claimTurn(42, 7, "Describe", [image, file]);
  await service.executeTurn(42, 7, runVersion, () => {});
  const content = requestBody.messages.at(-1).content;
  assert.equal(content[0].type, "text");
  assert.deepEqual(content.slice(1), [{ type: "image_url", image_url: { url: image.url } }]);
});


function retryStorage() {
  return new OssAgentAttachmentStorageMapper({
    ALIYUN_OSS_ENDPOINT: "oss-cn-beijing.aliyuncs.com",
    ALIYUN_OSS_BUCKET: "dinqor",
    ALIYUN_OSS_ACCESS_KEY_ID: "test-access-key",
    ALIYUN_OSS_ACCESS_KEY_SECRET: "test-access-secret",
  }, async () => {});
}

test("cancelled attachment PUT does not retry or start a new request", async () => {
  const controller = new AbortController();
  const reason = new DOMException("cancelled", "AbortError");
  let calls = 0;
  mock.method(globalThis, "fetch", async (_url, init) => {
    calls++; controller.abort(reason); init.signal.throwIfAborted();
  });
  await assert.rejects(retryStorage().write("42/test.pdf", new Uint8Array([1]), "application/pdf", controller.signal), error => error === reason);
  assert.equal(calls, 1);
  await assert.rejects(retryStorage().write("42/test.pdf", new Uint8Array([1]), "application/pdf", controller.signal), error => error === reason);
  assert.equal(calls, 1);
});

test("Agent attachment PUT reconnects once after timeout using identical object and bytes", async () => {
  const calls = [];
  mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url: String(url), bytes: [...new Uint8Array(init.body)], signal: init.signal });
    if (calls.length === 1) throw new DOMException("upstream timeout", "TimeoutError");
    return new Response(null, { status: 200 });
  });
  await retryStorage().write("42/retry.png", new Uint8Array([1, 2, 3]), "image/png");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, calls[1].url);
  assert.deepEqual(calls[0].bytes, calls[1].bytes);
  assert.notEqual(calls[0].signal, calls[1].signal);
});

test("Agent attachment PUT retries transient OSS errors but never permission or signature errors", async () => {
  for (const status of [503, 429, 403, 400]) {
    const calls = [];
    mock.method(globalThis, "fetch", async () => {
      calls.push(status);
      return new Response(null, { status: calls.length === 1 ? status : 200 });
    });
    if (status === 503 || status === 429) {
      await retryStorage().write("42/retry.png", new Uint8Array([1]), "image/png");
      assert.equal(calls.length, 2);
    } else {
      await assert.rejects(retryStorage().write("42/retry.png", new Uint8Array([1]), "image/png"), /upload failed/);
      assert.equal(calls.length, 1);
    }
  }
});

test("Agent attachment PUT stops after two failed connections", async () => {
  let count = 0;
  mock.method(globalThis, "fetch", async () => { count++; throw new TypeError("network failed"); });
  await assert.rejects(retryStorage().write("42/retry.png", new Uint8Array([1]), "image/png"), /storage is unavailable/);
  assert.equal(count, 2);
});


test("Failed Content image upload never writes an Agent copy or attachment metadata", async () => {
  const { service, rows, written, removed } = attachmentHarness({
    async uploadImage() { throw new Error("Content unavailable"); },
    async deleteAsset() { throw new Error("must not delete an unknown asset"); },
  });
  await assert.rejects(service.upload(42, {
    name: "cover.png", type: "image/png", size: 2, bytes: new Uint8Array([1, 2]),
  }), /Content unavailable/);
  assert.equal(rows.size, 0);
  assert.deepEqual(written, []);
  assert.deepEqual(removed, []);
});


test("Attachment content reads require ownership and never accept caller storage URLs", async () => {
  let reads = 0;
  const service = new AgentAttachmentService({
    async findOwned(userId, id) {
      return userId === 42 && id === 8
        ? { id, userId, objectKey: "42/document.docx", name: "resume.docx", contentType: "application/octet-stream", size: 3 }
        : null;
    },
  }, { async read(key, maxBytes) {
    reads++;
    assert.equal(key, "42/document.docx");
    assert.equal(maxBytes, 3);
    return new Uint8Array([1, 2, 3]);
  } });
  await assert.rejects(service.readOwned(99, 8), error => error.status === 404);
  assert.equal(reads, 0);
  const request = new Request("https://agent.test/api/agent/conversations/attachments/8/content");
  const unauthenticated = await handleAgentAttachmentRequest(request, service, async () => new Response(null, { status: 401 }));
  assert.equal(unauthenticated.status, 401);
  assert.equal(reads, 0);
  const response = await handleAgentAttachmentRequest(request, service, async () => 42);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.match(response.headers.get("content-disposition"), /attachment/);
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3]);
});

test("Attachment content reads support content-media image attachments with ownership checks", async () => {
  const pngBytes = new Uint8Array([137, 80, 78, 71]);
  mock.method(globalThis, "fetch", async (input) => {
    assert.equal(String(input), "https://media.example/clean-math.png");
    return new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } });
  });
  const mediaAssets = {
    async uploadImage() { return { id: 73, url: "https://media.example/clean-math.png" }; },
    async deleteAsset() {},
    async findOwned(userId, id) {
      return userId === 42 && id === 73 ? { id: 73, url: "https://media.example/clean-math.png" } : null;
    },
  };
  const { service } = attachmentHarness(mediaAssets);
  const uploaded = await service.upload(42, {
    name: "数学练习_已去除答案.png", type: "image/png", size: pngBytes.byteLength, bytes: pngBytes,
  });

  const request = new Request(`https://agent.test/api/agent/conversations/attachments/${uploaded.id}/content`);
  const forbidden = await handleAgentAttachmentRequest(request, service, async () => 99);
  assert.equal(forbidden.status, 404);

  const response = await handleAgentAttachmentRequest(request, service, async () => 42);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [...pngBytes]);
});

test("Attachment content maps missing ownership and incomplete bytes to HTTP errors", async () => {
  const { service } = attachmentHarness();
  const response = await handleAgentAttachmentRequest(
    new Request("https://agent.test/api/agent/conversations/attachments/8/content"), service, async () => 42,
  );
  assert.equal(response.status, 404);
  assert.equal((await response.json()).code, 404);
  const truncated = new AgentAttachmentService({
    async findOwned() { return { objectKey: "42/doc.txt", size: 4 }; },
  }, { async read() { return new Uint8Array([1]); } });
  await assert.rejects(truncated.readOwned(42, 8), error => error.status === 502);
});

test("OSS document reads enforce declared and streaming limits and never forward browser headers", async () => {
  let oversized = false;
  mock.method(globalThis, "fetch", async (input, init) => {
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers, undefined);
    return new Response(new Uint8Array(oversized ? [1, 2, 3, 4] : [1, 2, 3]));
  });
  const storage = new OssAgentAttachmentStorageMapper({
    ALIYUN_OSS_ENDPOINT: "https://oss-cn-beijing.aliyuncs.com",
    ALIYUN_OSS_BUCKET: "dinqor-test", ALIYUN_OSS_REGION: "cn-beijing",
    ALIYUN_OSS_ACCESS_KEY_ID: "test-key", ALIYUN_OSS_ACCESS_KEY_SECRET: "test-secret",
  });
  assert.deepEqual([...await storage.read("42/doc.txt", 3)], [1, 2, 3]);
  oversized = true;
  await assert.rejects(storage.read("42/doc.txt", 3), /exceeds/);
});

test("Managed attachment rules allow configured archive extensions while legacy OSS retains its whitelist and audio is natively supported", async () => {
  const audioFile = { name: "瑶族舞曲.m4a", type: "audio/mp4", size: 2, bytes: new Uint8Array([1, 2]) };
  const legacyUploaded = await attachmentHarness().service.upload(42, audioFile);
  assert.equal(legacyUploaded.name, audioFile.name);
  const modelResolved = await attachmentHarness().service.upload(42, audioFile);
  assert.equal(modelResolved.contentType, "audio/mp4");

  const customRuleFile = { name: "bundle.zip", type: "application/zip", size: 2, bytes: new Uint8Array([3, 4]) };
  const managed = attachmentHarness(undefined, { usesConfiguredFileRules: true });
  const uploaded = await managed.service.upload(42, customRuleFile);
  assert.equal(uploaded.name, customRuleFile.name);
  assert.equal(managed.written.length, 1);
  await assert.rejects(attachmentHarness().service.upload(42, customRuleFile), /暂不支持/);
});

test("M4A reaches configured storage rules and rejected files never create metadata", async () => {
  const { HttpManagedStorageMapper } = await import("../.test-build/mappers/http-managed-storage-mapper.js");
  const env = { STORAGE_SERVICE_ENABLED: "true", STORAGE_SERVICE_URL: "https://storage.test", STORAGE_SERVICE_TOKEN: "test-token" };
  const file = { name: "music.m4a", type: "audio/mp4", size: 2, bytes: new Uint8Array([1, 2]) };
  let calls = 0;
  const storage = new HttpManagedStorageMapper(env, {}, async (url, init) => {
    calls++;
    assert.equal(init.headers["x-storage-purpose"], "agent.attachment");
    assert.equal(decodeURIComponent(init.headers["x-file-name"]), "music.m4a");
    return Response.json({ code: 415, message: "unsupported", data: null }, { status: 415 });
  });
  const service = new AgentAttachmentService({ create() { assert.fail("Rejected files must not create metadata"); } }, storage);
  await assert.rejects(service.upload(42, file), error => error.status === 415);
  assert.equal(calls, 1);
  assert.equal(new HttpManagedStorageMapper({ ...env, STORAGE_SERVICE_ENABLED: "false" }, {}).usesConfiguredFileRules, false);
});

test("Responses API omits input_file for non-PDF binary attachments like m4a and degrades when PDF input_file returns 400", async () => {
  const managed = attachmentHarness(undefined, { usesConfiguredFileRules: true });
  const audio = await managed.service.upload(42, {
    name: "瑶族舞曲.m4a",
    type: "audio/x-m4a",
    size: 4,
    bytes: new Uint8Array([1, 2, 3, 4]),
  });
  const pdf = await managed.service.upload(42, {
    name: "slides.pdf",
    type: "application/pdf",
    size: 4,
    bytes: new Uint8Array([5, 6, 7, 8]),
  });

  const audioHarness = runHarness("RESPONSES", managed.service, []);
  let audioBody;
  mock.method(globalThis, "fetch", async (_input, init) => {
    audioBody = JSON.parse(init.body);
    return new Response('data: {"type":"response.output_text.delta","delta":"Audio noted"}\n\ndata: [DONE]\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const v1 = await audioHarness.service.claimTurn(42, 7, "听一下这段音频", [audio]);
  await audioHarness.service.executeTurn(42, 7, v1, () => {});
  const audioBlocks = audioBody.input.at(-1).content;
  assert.deepEqual(audioBlocks.map((b) => b.type), ["input_text"]);
  assert.match(audioBlocks[0].text, /附件无法读取：瑶族舞曲\.m4a/);

  mock.restoreAll();
  const pdfHarness = runHarness("RESPONSES", managed.service, []);
  const seenPayloads = [];
  mock.method(globalThis, "fetch", async (_input, init) => {
    const parsed = JSON.parse(init.body);
    seenPayloads.push(parsed);
    const hasFile = parsed.input.some((item) => Array.isArray(item.content) && item.content.some((c) => c.type === "input_file"));
    if (hasFile) return new Response("unsupported input_file", { status: 400 });
    return new Response('data: {"type":"response.output_text.delta","delta":"Fallback succeeded"}\n\ndata: [DONE]\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const v2 = await pdfHarness.service.claimTurn(42, 7, "看看这份文档", [pdf]);
  await pdfHarness.service.executeTurn(42, 7, v2, () => {});
  assert.equal(seenPayloads.length, 2);
  assert.deepEqual(seenPayloads[0].input.at(-1).content.map((b) => b.type), ["input_text", "input_file"]);
  assert.deepEqual(seenPayloads[1].input.at(-1).content.map((b) => b.type), ["input_text"]);
  assert.equal(pdfHarness.state.status, "ready");
});

test("external service diagnostics probes canonical /health endpoints and reports endpointHost", async () => {
  const { probeExternalServices } = await import("../.test-build/services/external-service-diagnostics.js");
  const hitPaths = [];
  const result = await probeExternalServices({
    PPT_RENDERER_URL: "https://ppt.example.com",
    PPT_RENDERER_TOKEN: "ppt-token",
    DOCUMENT_CONVERTER_URL: "https://doc.example.com/base",
    DOCUMENT_CONVERTER_TOKEN: "doc-token",
    STORAGE_SERVICE_URL: "https://storage.example.com",
    STORAGE_SERVICE_TOKEN: "storage-token",
  }, async (input) => {
    const url = new URL(input);
    hitPaths.push(`${url.host}${url.pathname}`);
    return Response.json({ status: "ok", sqlite: "ready" });
  });
  assert.deepEqual(hitPaths.sort(), [
    "doc.example.com/health",
    "ppt.example.com/health",
    "storage.example.com/health",
  ]);
  assert.equal(result.storage.status, "ready");
  assert.equal(result.storage.database, "ok");
  assert.equal(result.storage.endpointHost, "storage.example.com");
  assert.equal(result["ppt-renderer"].status, "ready");
  assert.equal(result["document-converter"].status, "ready");

  const proxyResult = await probeExternalServices({
    PPT_RENDERER_URL: "https://proxy.example.com",
    PPT_RENDERER_TOKEN: "ppt-token",
    DOCUMENT_CONVERTER_URL: "https://proxy.example.com",
    DOCUMENT_CONVERTER_TOKEN: "doc-token",
    STORAGE_SERVICE_URL: "https://proxy.example.com",
    STORAGE_SERVICE_TOKEN: "storage-token",
  }, async (input, init) => {
    const url = new URL(input);
    const auth = new Headers(init?.headers).get("authorization");
    if (url.pathname === "/health") return new Response("<html>404</html>", { status: 404, headers: { "content-type": "text/html" } });
    if (url.pathname.startsWith("/v1/files/")) {
      return auth === "Bearer storage-token"
        ? Response.json({ code: 404, message: "File not found", data: null }, { status: 404 })
        : Response.json({ code: 401, message: "Unauthorized", data: null }, { status: 401 });
    }
    if (url.pathname === "/v1/info") return new Response("<html>404</html>", { status: 404, headers: { "content-type": "text/html" } });
    if (url.pathname === "/v1/convert") {
      return auth === "Bearer doc-token"
        ? Response.json({ detail: "Unsupported document" }, { status: 400 })
        : Response.json({ detail: "Unauthorized" }, { status: 401 });
    }
    if (url.pathname === "/v1/render") {
      return auth === "Bearer ppt-token"
        ? Response.json({ detail: "Invalid slide data" }, { status: 400 })
        : Response.json({ detail: "Unauthorized" }, { status: 401 });
    }
    return new Response(null, { status: 500 });
  });
  assert.equal(proxyResult.storage.status, "ready");
  assert.equal(proxyResult.storage.database, "ok");
  assert.equal(proxyResult["ppt-renderer"].status, "ready");
  assert.equal(proxyResult["document-converter"].status, "ready");
});

test('ZIP delivery stays output-only at the public multipart boundary',async()=>{
  const form=new FormData();form.set('file',new File([new Uint8Array([80,75,3,4])],'成品.ZIP',{type:'application/zip'}));
  const request=new Request('https://agent.test/api/agent/conversations/attachments',{method:'POST',body:form});
  const response=await handleAgentAttachmentRequest(request,{async upload(){assert.fail('public upload must not reach storage');}},async()=>42);
  assert.equal(response.status,415);
  const {service,written}=attachmentHarness();
  const file={name:'成品.zip',type:'application/zip',size:4,bytes:new Uint8Array([80,75,3,4])};
  const archived=await service.upload(42,file,undefined,'sandbox');
  assert.equal(archived.contentType,'application/zip');
  assert.deepEqual(written[0].bytes,[...file.bytes]);
});
test("owned media retries a truncated body once without changing ownership or asset", async () => {
  let calls = 0;
  mock.method(globalThis, "fetch", async (_, init) => {
    assert.deepEqual(JSON.parse(init.body), { userId: 42, id: 386 });
    return new Response(++calls === 1 ? "a" : "abc", { headers: { "content-type":"image/png", "content-length":"3" } });
  });
  const media = new ContentAgentMediaMapper({ CONTENT_AUTOMATION_SERVICE_URL:"https://content.example", CONTENT_AUTOMATION_SERVICE_TOKEN:"test" });
  assert.equal((await media.readOwned(42,386)).bytes.length,3);
  assert.equal(calls,2);
});

test("recordGenerated preserves idempotency headers across 429, 503 and timeout retries", async () => {
  const seen = [];
  const pauses = [];
  mock.method(globalThis, "fetch", async (_url, init) => {
    seen.push(init.headers);
    if (seen.length === 1) throw new DOMException("timed out", "TimeoutError");
    if (seen.length === 2) return new Response("busy", { status: 429 });
    if (seen.length === 3) return new Response("unavailable", { status: 503 });
    return Response.json({ id: 487, url: "https://cdn.example/487.png", width: 1024, height: 1365, contentType: "image/png" });
  });
  const mapper = new ContentAgentMediaMapper(
    { CONTENT_AUTOMATION_SERVICE_URL: "https://content.example", CONTENT_AUTOMATION_SERVICE_TOKEN: "service-token" },
    async (ms) => { pauses.push(ms); },
  );
  const asset = await mapper.recordGenerated(42, "agent-image.png", "image/png", new Uint8Array([1, 2, 3]), '{"title":"19｜送不走"}');
  assert.equal(asset.id, 487);
  assert.equal(seen.length, 4);
  assert.equal(pauses.length, 3);
  const key = seen[0]["x-dinqor-idempotency-key"];
  const month = seen[0]["x-dinqor-idempotency-month"];
  assert.match(key, /^[0-9a-f-]{36}$/i);
  assert.match(month, /^\d{4}\/\d{2}$/);
  assert.deepEqual(seen.map(h => h["x-dinqor-idempotency-key"]), [key, key, key, key]);
  assert.deepEqual(seen.map(h => h["x-dinqor-idempotency-month"]), [month, month, month, month]);
  assert.deepEqual(seen.map(h => h["x-dinqor-retry-attempt"]), ["1", "2", "3", "4"]);
});
