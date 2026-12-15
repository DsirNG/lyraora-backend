import assert from "node:assert/strict";
import test from "node:test";
import { AgentImageService } from "../.test-build/services/agent-image-service.js";
import { CoreAgentImageModelMapper } from "../.test-build/mappers/core-agent-image-model-mapper.js";
import { OpenAiAgentImageMapper } from "../.test-build/mappers/openai-agent-image-mapper.js";
import { AgentImageProviderError } from "../.test-build/interfaces/agent-image-provider-error.js";

test("Image failures identify HTTP, image, usage and response stages without leaking provider secrets", async () => {
  const endpoint = { providerId: 8, baseUrl: "https://models.example/v1", apiKey: "secret-key",
    model: "image-model", apiStyle: "IMAGES_GENERATIONS" };
  const cases = [
    [() => new Response("secret-provider-body", { status: 401 }), "http", 401],
    [() => new Response("secret-invalid-json"), "response", 200],
    [() => Response.json({ data: [{ url: "https://private.example/secret" }] }), "image", undefined],
    [() => Response.json({ data: [{ b64_json: "YQ==" }] }), "usage", undefined],
    [() => { throw new Error("secret-network-error"); }, "request", undefined],
  ];
  for (const [response, stage, status] of cases) {
    await assert.rejects(new OpenAiAgentImageMapper(async () => response()).generate(endpoint, "private-prompt"), error => {
      assert.ok(error instanceof AgentImageProviderError);
      assert.equal(error.stage, stage);
      assert.equal(error.providerStatus, status);
      assert.doesNotMatch(JSON.stringify(error) + error.message, /secret|private/);
      return true;
    });
  }
});

test("Image service logs safe failure context and still tries the configured fallback", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args));
  const endpoint = { providerId: 8, baseUrl: "https://private.example", apiKey: "secret-key",
    model: "private-model", apiStyle: "IMAGES_GENERATIONS" };
  let attempts = 0;
  const service = new AgentImageService(
    { async candidates() { return { managed: true, endpoints: [endpoint, { ...endpoint, providerId: 9 }] }; } },
    { async generate() { attempts++; throw new AgentImageProviderError("http", 403); } },
    { async recordGenerated() { throw new Error("unused"); }, async findOwned() { return null; } },
    { async ensureAvailable() { return true; }, async chargeTokens() {} },
  );
  await assert.rejects(service.generate(42, 229, 3, { prompt: "private-prompt" }), error => {
    assert.match(error.message, /图片生成模型调用失败/);
    assert.deepEqual(error.details?.upstreamRequest, {
      models: ["private-model", "private-model"],
      size: "1024x1024",
      outputFormat: "png",
    });
    assert.equal(error.details?.upstreamResponse?.status, "failed");
    assert.equal(error.details?.upstreamResponse?.attempts?.length, 2);
    assert.equal(error.details?.upstreamResponse?.attempts?.[0]?.providerId, 8);
    assert.equal(error.details?.upstreamResponse?.attempts?.[0]?.stage, "http");
    assert.equal(error.details?.upstreamResponse?.attempts?.[0]?.providerStatus, 403);
    assert.equal(typeof error.details?.upstreamResponse?.attempts?.[0]?.durationMs, "number");
    assert.doesNotMatch(JSON.stringify(error.details), /secret|private-prompt|private\.example/);
    return true;
  });
  assert.equal(attempts, 2);
  assert.equal(warnings.length, 2);
  assert.deepEqual(warnings[0][1], { conversationId: 229, runVersion: 3, providerId: 8,
    apiStyle: "IMAGES_GENERATIONS", stage: "http", providerStatus: 403, networkReason: undefined });
  assert.doesNotMatch(JSON.stringify(warnings), /secret|private/);
});

const png = Uint8Array.from(Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000b4944415408d763f8cfc000000301010018dd8db10000000049454e44ae426082",
  "hex",
));

test("Image preview is delivered before slow OSS storage and survives a storage failure", async () => {
  let rejectStorage;
  let preview;
  let chargeCount = 0;
  let storageStarted;
  const started = new Promise(resolve => { storageStarted = resolve; });
  const storage = new Promise((_resolve, reject) => { rejectStorage = reject; });
  const endpoint = { providerId: 8, baseUrl: "https://models.example/v1", apiKey: "secret",
    model: "image-model", apiStyle: "IMAGES_GENERATIONS" };
  const service = new AgentImageService(
    { async candidates() { return { managed: true, endpoints: [endpoint] }; } },
    { async generate() { return { bytes: png, contentType: "image/png", extension: "png", model: "image-model",
      size: "1024x1024", usage: { inputTokens: 40, outputTokens: 160, cachedTokens: 0 } }; } },
    { async recordGenerated() { assert.ok(preview); storageStarted(); return storage; }, async findOwned() { return null; } },
    { async ensureAvailable() { return true; }, async chargeTokens() { chargeCount++; } },
  );
  let settled = false;
  const result = service.generate(42, 7, 1, { prompt: "dog", title: "Dog" }, async value => { preview = value; });
  void result.then(() => { settled = true; }, () => { settled = true; });
  await started;
  assert.equal(settled, false);
  assert.equal(preview.url, `data:image/png;base64,${Buffer.from(png).toString("base64")}`);
  assert.equal(preview.title, "Dog");
  assert.equal(preview.storageStatus, "saving");
  assert.equal(chargeCount, 0);
  rejectStorage(new Error("storage unavailable"));
  await assert.rejects(result, /保存到素材库失败/);
  assert.ok(preview.url.startsWith("data:image/png;base64,"));
  assert.equal(chargeCount, 0);
});

test("Agent image model mapper uses the protected cross-account Core image-feature contract", async () => {
  let request;
  const mapper = new CoreAgentImageModelMapper({
    CORE_SERVICE_URL: "https://core.example/base",
    CORE_SERVICE_TOKEN: "service-secret",
    CORE_SERVICE: { async fetch(value) {
      request = value;
      return Response.json({ managed: true, candidates: [{
        providerId: 8, baseUrl: "https://models.example/v1", apiKey: "model-secret",
        model: "image-model", apiStyle: "IMAGES_GENERATIONS",
      }] });
    } },
  });
  const result = await mapper.candidates();
  assert.equal(new URL(request.url).pathname, "/internal/agent/image-model-config");
  assert.equal(request.headers.get("x-dinqor-service-token"), "service-secret");
  assert.deepEqual(result, { managed: true, endpoints: [{
    providerId: 8, baseUrl: "https://models.example/v1", apiKey: "model-secret",
    model: "image-model", apiStyle: "IMAGES_GENERATIONS",
  }] });
});

test("OpenAI-compatible image mapper sends bounded image requests and parses provider usage", async () => {
  let requestUrl;
  let requestBody;
  const mapper = new OpenAiAgentImageMapper(async (input, init) => {
    requestUrl = input;
    requestBody = JSON.parse(init.body);
    assert.equal(init.redirect, "manual");
    assert.equal(init.signal, undefined);
    return Response.json({
      data: [{ b64_json: Buffer.from(png).toString("base64"), size: "1024x1024" }],
      usage: { input_tokens: 40, output_tokens: 160 },
    });
  });
  const result = await mapper.generate({
    providerId: 8, baseUrl: "https://models.example/v1", apiKey: "model-secret",
    model: "image-model", apiStyle: "IMAGES_GENERATIONS",
  }, "draw a small database diagram");
  assert.equal(requestUrl, "https://models.example/v1/images/generations");
  assert.equal(requestBody.model, "image-model");
  assert.equal(requestBody.prompt, "draw a small database diagram");
  assert.equal(requestBody.response_format, "b64_json");
  assert.deepEqual([...result.bytes], [...png]);
  assert.deepEqual(result.usage, { inputTokens: 40, outputTokens: 160, cachedTokens: 0 });
});

test("Agent image service records generated assets in Content and charges the Core image ledger", async () => {
  const calls = [];
  const endpoint = {
    providerId: 8, baseUrl: "https://models.example/v1", apiKey: "model-secret",
    model: "image-model", apiStyle: "IMAGES_GENERATIONS",
  };
  const service = new AgentImageService({
    async candidates() { return { managed: true, endpoints: [endpoint] }; },
  }, {
    async generate(value, prompt) {
      assert.deepEqual(value, endpoint);
      assert.match(prompt, /small database diagram/);
      return {
        bytes: png, contentType: "image/png", extension: "png", model: value.model,
        size: "1024x1024", usage: { inputTokens: 40, outputTokens: 160, cachedTokens: 0 },
      };
    },
  }, {
    async recordGenerated(...args) {
      calls.push(["media", ...args]);
      return { id: 99, url: "https://cdn.example/99.png", width: 1, height: 1, contentType: "image/png" };
    },
    async findOwned() { return null; },
  }, {
    async ensureAvailable() { return true; },
    async chargeTokens(value) { calls.push(["billing", value]); },
  });

  const result = await service.generate(42, 7, 3, {
    prompt: "small database diagram", title: "D1 illustration",
  });
  assert.equal(result.assetId, 99);
  assert.equal(result.url, "https://cdn.example/99.png");
  assert.deepEqual(JSON.parse(calls[0][5]), {
    title: "D1 illustration", prompt: "small database diagram", style: "tool",
    model: "image-model", size: "1024x1024", aspectRatio: "1:1",
  });
  assert.deepEqual(calls[1][1], {
    userId: 42, bizType: "blog-agent-illustration", bizKey: "agent-image:99", bizRef: "asset:99",
    inputTokens: 40, outputTokens: 160, cachedTokens: 0, model: "image-model", remark: "智能体生成图片",
  });
});

test("Agent image service rejects invalid prompts and refuses unmanaged missing models", async () => {
  const service = new AgentImageService(
    { async candidates() { return { managed: false, endpoints: [] }; } },
    { async generate() { throw new Error("should not be called"); } },
    { async recordGenerated() { throw new Error("should not be called"); }, async findOwned() { return null; } },
    { async ensureAvailable() { return true; }, async chargeTokens() {} },
  );
  await assert.rejects(service.generate(42, 7, 1, { prompt: "" }), /有效参数 prompt/);
  await assert.rejects(service.generate(42, 7, 1, { prompt: "valid" }), /模型尚未配置/);
});

test("Agent image resend looks up a media asset using the authenticated owner", async () => {
  let lookup;
  const service = new AgentImageService(
    { async candidates() { return { managed: false, endpoints: [] }; } },
    { async generate() { throw new Error("not used"); } },
    {
      async recordGenerated() { throw new Error("not used"); },
      async findOwned(userId, id) {
        lookup = [userId, id];
        return { id, url: "https://cdn.example/44.png", originalName: "Diagram", contentType: "image/png", width: 1, height: 1 };
      },
    },
    { async ensureAvailable() { return true; }, async chargeTokens() {} },
  );
  assert.deepEqual(await service.findOwned(42, 44), {
    assetId: 44, url: "https://cdn.example/44.png", title: "Diagram", contentType: "image/png",
  });
  assert.deepEqual(lookup, [42, 44]);
});

test("OpenAiAgentImageMapper extracts Markdown-wrapped base64 data URLs from CHAT_COMPLETIONS", async () => {
  const samplePngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const mapper = new OpenAiAgentImageMapper(async () => Response.json({
    choices: [{
      message: {
        content: `![image_1](data:image/png;base64,${samplePngBase64})`,
      },
    }],
    usage: { prompt_tokens: 120, completion_tokens: 450 },
  }));
  const generated = await mapper.generate({
    providerId: 1,
    baseUrl: "https://api.okimo.example/v1",
    apiKey: "sk-test",
    model: "gpt-image-2",
    apiStyle: "CHAT_COMPLETIONS",
  }, "a cute corgi");
  assert.equal(generated.contentType, "image/png");
  assert.equal(generated.extension, "png");
  assert.ok(generated.bytes.byteLength > 20);
  assert.deepEqual(generated.usage, { inputTokens: 120, outputTokens: 450, cachedTokens: 0 });
});

test("Image edit posts the original bytes as multipart to /images/edits", async () => {
  const endpoint = { providerId: 8, baseUrl: "https://models.example/v1/", apiKey: "secret-key",
    model: "gpt-image-2.5-flare", apiStyle: "IMAGES_GENERATIONS" };
  let seen;
  const mapper = new OpenAiAgentImageMapper(async (url, init) => {
    seen = { url, init };
    return Response.json({ data: [{ b64_json: "aGVsbG8=" }], usage: { input_tokens: 11, output_tokens: 22 } });
  });
  const result = await mapper.edit(endpoint, {
    image: { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" },
    mask: { bytes: new Uint8Array([4, 5]), contentType: "image/png" },
    prompt: "remove the red marks",
  });
  assert.equal(seen.url, "https://models.example/v1/images/edits");
  assert.equal(seen.init.method, "POST");
  assert.equal(seen.init.headers.authorization, "Bearer secret-key");
  assert.equal(seen.init.headers["content-type"], undefined);
  const form = seen.init.body;
  assert.ok(form instanceof FormData);
  assert.equal(form.get("model"), "gpt-image-2.5-flare");
  assert.equal(form.get("prompt"), "remove the red marks");
  assert.equal(form.get("n"), "1");
  assert.ok(form.get("image") instanceof Blob);
  assert.ok(form.get("mask") instanceof Blob);
  assert.equal(result.contentType, "image/png");
  assert.deepEqual(result.usage, { inputTokens: 11, outputTokens: 22, cachedTokens: 0 });
});

test("Image edit refuses chat-style endpoints because they expose no edit route", async () => {
  const mapper = new OpenAiAgentImageMapper(async () => {
    throw new Error("provider must not be called");
  });
  await assert.rejects(mapper.edit({
    providerId: 8, baseUrl: "https://models.example/v1", apiKey: "k",
    model: "chat-image", apiStyle: "CHAT_COMPLETIONS",
  }, {
    image: { bytes: new Uint8Array([1]), contentType: "image/png" },
    prompt: "remove the red marks",
  }), error => {
    assert.ok(error instanceof AgentImageProviderError);
    assert.equal(error.stage, "request");
    return true;
  });
});

test("Image edit reads the owned source, requests edit capability candidates, saves the result and charges it", async () => {
  const endpoint = { providerId: 8, baseUrl: "https://models.example/v1", apiKey: "k",
    model: "gpt-image-2.5-flare", apiStyle: "IMAGES_GENERATIONS" };
  let requestedMode;
  let edited;
  let charged;
  const service = new AgentImageService(
    { async candidates(mode) { requestedMode = mode; return { managed: true, endpoints: [endpoint] }; } },
    {
      async generate() { throw new Error("generate must not be used for an edit"); },
      async edit(_endpoint, input) {
        edited = input;
        return { bytes: new Uint8Array([9, 9]), contentType: "image/png", extension: "png",
          model: "gpt-image-2.5-flare", size: "1024x1024",
          usage: { inputTokens: 5, outputTokens: 7, cachedTokens: 0 } };
      },
    },
    {
      async recordGenerated() {
        return { id: 77, url: "https://cdn.example/77.png", width: 100, height: 200, contentType: "image/png" };
      },
      async findOwned() { return null; },
      async readOwned(userId, id) {
        assert.equal(userId, 42);
        assert.equal(id, 55);
        return { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
      },
    },
    { async chargeTokens(input) { charged = input; } },
  );
  const result = await service.edit(42, 229, 3, { imageAssetId: 55, prompt: "erase the red answers" });
  assert.equal(requestedMode, "edit");
  assert.equal(edited.image.bytes.byteLength, 3);
  assert.equal(edited.prompt, "erase the red answers");
  assert.equal(result.assetId, 77);
  assert.equal(charged.bizKey, "agent-image:77");
  assert.equal(charged.inputTokens, 5);
  assert.equal(charged.outputTokens, 7);
});

test("CoreAgentImageModelMapper passes edit mode to Core and restricts local fallback to IMAGES_GENERATIONS", async () => {
  let receivedBody;
  const managed = new CoreAgentImageModelMapper({
    CORE_SERVICE_URL: "https://core.example",
    CORE_SERVICE_TOKEN: "secret",
    CORE_SERVICE: {
      async fetch(req) {
        receivedBody = await req.json();
        return Response.json({
          managed: true,
          candidates: [{ providerId: 3, baseUrl: "https://models.example/v1", apiKey: "k", model: "gpt-image-edit", apiStyle: "IMAGES_GENERATIONS" }],
        });
      },
    },
  });
  const resolved = await managed.candidates("edit");
  assert.deepEqual(receivedBody, { outputFormat: "edit" });
  assert.equal(resolved.endpoints[0].model, "gpt-image-edit");

  const localChat = new CoreAgentImageModelMapper({
    AGENT_IMAGE_MODEL_BASE_URL: "https://models.example/v1",
    AGENT_IMAGE_MODEL_API_KEY: "k",
    AGENT_IMAGE_MODEL_NAME: "chat-image",
    AGENT_IMAGE_MODEL_API_STYLE: "CHAT_COMPLETIONS",
  });
  assert.equal((await localChat.candidates("png")).endpoints.length, 1);
  assert.equal((await localChat.candidates("edit")).endpoints.length, 0);

  const localImages = new CoreAgentImageModelMapper({
    AGENT_IMAGE_MODEL_BASE_URL: "https://models.example/v1",
    AGENT_IMAGE_MODEL_API_KEY: "k",
    AGENT_IMAGE_MODEL_NAME: "gpt-image-local",
    AGENT_IMAGE_MODEL_API_STYLE: "IMAGES_GENERATIONS",
  });
  assert.equal((await localImages.candidates("edit")).endpoints.length, 1);
});

test("Image edit reports a missing source image instead of calling the provider", async () => {
  let called = false;
  const service = new AgentImageService(
    { async candidates() { return { managed: true, endpoints: [] }; } },
    { async generate() { called = true; throw new Error("unused"); },
      async edit() { called = true; throw new Error("unused"); } },
    { async recordGenerated() { throw new Error("unused"); }, async findOwned() { return null; },
      async readOwned() { return null; } },
    { async chargeTokens() {} },
  );
  await assert.rejects(service.edit(42, 229, 3, { imageAssetId: 55, prompt: "erase" }), error => {
    assert.equal(error.status, 404);
    return true;
  });
  assert.equal(called, false);
});

test("Image edit surfaces allowlisted upstream error reasons and full upstream summaries without leaking secrets", async () => {
  const endpoint = {
    providerId: 8,
    baseUrl: "https://models.example/v1",
    apiKey: "secret-key",
    model: "gpt-image-2.5-flare",
    apiStyle: "IMAGES_GENERATIONS",
  };
  const failingMapper = new OpenAiAgentImageMapper(async () => Response.json({
    error: { code: "content_policy_violation", message: "secret raw vendor details" },
  }, { status: 400 }));
  await assert.rejects(failingMapper.edit(endpoint, {
    image: { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" },
    prompt: "edit scene",
  }), (error) => {
    assert.ok(error instanceof AgentImageProviderError);
    assert.equal(error.providerStatus, 400);
    assert.equal(error.providerReason, "content_policy_violation");
    assert.doesNotMatch(JSON.stringify(error), /secret/);
    return true;
  });

  const service = new AgentImageService(
    { async candidates() { return { managed: true, endpoints: [endpoint] }; } },
    {
      async generate() { throw new Error("unused"); },
      async edit() {
        return {
          bytes: new Uint8Array([9, 8, 7, 6]),
          contentType: "image/png",
          extension: "png",
          model: "gpt-image-2.5-flare",
          size: "",
          usage: { inputTokens: 2657, outputTokens: 1613, cachedTokens: 0 },
        };
      },
    },
    {
      async recordGenerated() {
        return { id: 334, url: "https://cdn.example/334.png", width: 1086, height: 1448, contentType: "image/png" };
      },
      async findOwned() { return null; },
      async readOwned() { return { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" }; },
    },
    { async chargeTokens() {} },
  );
  const succeeded = await service.edit(42, 306, 25, { imageAssetId: 324, prompt: "保留成年父子服装，改为深夜老屋场景" });
  assert.equal(succeeded.upstreamRequest.route, "/images/edits");
  assert.equal(succeeded.upstreamRequest.providerId, 8);
  assert.equal(succeeded.upstreamRequest.sourceAssetId, 324);
  assert.equal(succeeded.upstreamRequest.sourceBytes, 3);
  assert.equal(succeeded.upstreamRequest.prompt, "保留成年父子服装，改为深夜老屋场景");
  assert.equal(succeeded.upstreamResponse.size, "1086x1448");
  assert.equal(succeeded.upstreamResponse.outputBytes, 4);
  assert.equal(typeof succeeded.upstreamResponse.durationMs, "number");
});

test("Multi-reference image generation supports both CHAT_COMPLETIONS and IMAGES_GENERATIONS fallback while enforcing ownership", async () => {
  const seenRequests = [];
  const mapper = new OpenAiAgentImageMapper(async (url, init) => {
    seenRequests.push({ url: String(url), init });
    if (String(url).endsWith("/chat/completions")) {
      return new Response("upstream busy", { status: 503 });
    }
    return Response.json({
      data: [{ b64_json: Buffer.from(png).toString("base64"), size: "768x1024" }],
      usage: { input_tokens: 180, output_tokens: 420 },
    });
  });

  const chatEndpoint = {
    providerId: 1, baseUrl: "https://chat.example/v1", apiKey: "secret-1",
    model: "gpt-image-2.5-flare", apiStyle: "CHAT_COMPLETIONS",
  };
  const imagesEndpoint = {
    providerId: 2, baseUrl: "https://images.example/v1", apiKey: "secret-2",
    model: "gpt-image-2.5-flare", apiStyle: "IMAGES_GENERATIONS",
  };

  const ownedAssets = new Map([
    [360, { bytes: png, contentType: "image/png" }],
    [372, { bytes: png, contentType: "image/png" }],
    [480, { bytes: png, contentType: "image/png" }],
  ]);
  const readCalls = [];
  let recordedMeta = null;

  const service = new AgentImageService(
    { async candidates() { return { managed: true, endpoints: [chatEndpoint, imagesEndpoint] }; } },
    mapper,
    {
      async recordGenerated(_u, _name, _ct, _bytes, meta) {
        recordedMeta = JSON.parse(meta);
        return { id: 512, url: "https://cdn.example/512.png", width: 768, height: 1024, contentType: "image/png" };
      },
      async findOwned() { return null; },
      async readOwned(userId, id) {
        readCalls.push([userId, id]);
        return userId === 42 ? (ownedAssets.get(id) ?? null) : null;
      },
    },
    { async ensureAvailable() { return true; }, async chargeTokens() {} },
  );

  // Reject unowned/missing reference asset
  await assert.rejects(
    service.generate(42, 321, 9, { prompt: "新镜头", reference_asset_ids: [360, 9999] }),
    /找不到属于当前用户的参考图素材/,
  );

  // Reject GIF with reference images
  await assert.rejects(
    service.generate(42, 321, 9, { prompt: "动图", output_format: "gif", reference_asset_ids: [360] }),
    /GIF 输出暂不支持参考图垫图/,
  );

  readCalls.length = 0;
  const result = await service.generate(42, 321, 9, {
    title: "第四集 01｜灵堂回望",
    aspect_ratio: "3:4",
    prompt: "参考图1为舅舅面貌服装，参考图2为西屋门窗结构，参考图3为缺口蓝边碗，拍摄全新俯视镜头",
    reference_asset_ids: [360, 372, 360, 480],
  });

  // Deduplicated [360, 372, 480] read once under verified owner 42
  assert.deepEqual(readCalls, [[42, 360], [42, 372], [42, 480]]);
  assert.deepEqual(result.referenceAssetIds, [360, 372, 480]);
  assert.deepEqual(recordedMeta.referenceAssetIds, [360, 372, 480]);

  // First attempt hit CHAT_COMPLETIONS with 3 inline data URLs + 1 text prompt
  assert.equal(seenRequests.length, 2);
  assert.equal(seenRequests[0].url, "https://chat.example/v1/chat/completions");
  const chatBody = JSON.parse(seenRequests[0].init.body);
  assert.equal(chatBody.messages[0].content.length, 4);
  assert.equal(chatBody.messages[0].content[0].type, "image_url");
  assert.match(chatBody.messages[0].content[0].image_url.url, /^data:image\/png;base64,/);
  assert.equal(chatBody.messages[0].content[3].type, "text");
  assert.match(chatBody.messages[0].content[3].text, /已附带 3 张参考图/);

  // Fallback attempt hit IMAGES_GENERATIONS /v1/images/edits with multipart image[]
  assert.equal(seenRequests[1].url, "https://images.example/v1/images/edits");
  assert.ok(seenRequests[1].init.body instanceof FormData);
  const multipartImages = seenRequests[1].init.body.getAll("image[]");
  assert.equal(multipartImages.length, 3);
  assert.equal(result.upstreamRequest.route, "/images/edits");
  assert.deepEqual(result.upstreamRequest.referenceAssetIds, [360, 372, 480]);
});
