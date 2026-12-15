import assert from "node:assert/strict";
import test from "node:test";
import { inspectAnimatedGif } from "@dinqor/worker-runtime/gif";
import { AgentImageService } from "../.test-build/services/agent-image-service.js";
import { OpenAiAgentImageMapper } from "../.test-build/mappers/openai-agent-image-mapper.js";
import { CoreAgentImageModelMapper } from "../.test-build/mappers/core-agent-image-model-mapper.js";
import { IMAGE_GENERATION_TOOLS } from "../.test-build/services/agent-tool-definitions.js";

// Two independently encoded 2x2 frames, red then blue, each with a 200ms delay.
const encoded = "R0lGODlhAgACAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAFAAAACwAAAAAAgACAAAIBgABCAQQEAAh+QQBFAABACwAAAAAAgACAIEAAP8AAAAAAAAAAAAIBgABCAQQEAA7";
const bytes = Uint8Array.from(Buffer.from(encoded, "base64"));
const endpoint = { providerId: 1, baseUrl: "https://models.example/v1", apiKey: "private-key", model: "gpt-image-2.6-flare", apiStyle: "IMAGES_GENERATIONS" };
const reply = () => Response.json({ data: [{ b64_json: encoded }], usage: { input_tokens: 10, output_tokens: 40 } });

test("GIF inspection counts actual image blocks and rejects static, truncated and malformed files", () => {
  assert.deepEqual(inspectAnimatedGif(bytes), { frameCount: 2, durationMs: 400, width: 2, height: 2 });
  for (const invalid of [new Uint8Array(), bytes.subarray(0, bytes.length - 1), Uint8Array.from([...bytes, 0]),
    Uint8Array.from(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64")),
    Uint8Array.from(Buffer.from("GIF89a,NOT AN ANIMATION"))]) assert.throws(() => inspectAnimatedGif(invalid));
  const spoofed = bytes.slice(); spoofed[6] = 0; spoofed[7] = 0;
  assert.throws(() => inspectAnimatedGif(spoofed));
});

test("native GIF request sends animation controls without unsupported legacy or streaming fields", async () => {
  const mapper = new OpenAiAgentImageMapper(async (url, init) => {
    assert.equal(url, "https://models.example/v1/images/generations");
    assert.deepEqual(JSON.parse(init.body), { model: endpoint.model, prompt: "cat waving, seamless loop", size: "auto", n: 1,
      output_format: "gif", frame_count: 2, frame_duration_ms: 200 });
    assert.equal(init.redirect, "manual");
    return reply();
  });
  const result = await mapper.generate(endpoint, "cat waving, seamless loop", { outputFormat: "gif", frameCount: 2, frameDurationMs: 200 });
  assert.equal(result.contentType, "image/gif");
  assert.equal(result.extension, "gif");
  assert.equal(result.size, "2x2");
  assert.equal(result.animation.frameCount, 2);
  assert.deepEqual(result.bytes, bytes);
});

test("GPT still images omit deprecated response_format while legacy providers retain it", async () => {
  const mapper = new OpenAiAgentImageMapper(async (_url, init) => {
    assert.equal(Object.hasOwn(JSON.parse(init.body), "response_format"), false);
    return reply();
  });
  await mapper.generate(endpoint, "cat");
});

test("GIF requests reject static or fake GIF responses and incompatible protocols", async () => {
  for (const data of [{ b64_json: "YQ==", content_type: "image/gif" }, { b64_json: "YQ==" }, { url: "https://private.example/pretend.gif" }]) {
    await assert.rejects(new OpenAiAgentImageMapper(async () => Response.json({ data: [data], usage: { input_tokens: 1, output_tokens: 1 } }))
      .generate(endpoint, "cat", { outputFormat: "gif" }), error => error.stage === "image");
  }
  await assert.rejects(new OpenAiAgentImageMapper(() => { throw new Error("must not fetch"); })
    .generate({ ...endpoint, apiStyle: "CHAT_COMPLETIONS" }, "cat", { outputFormat: "gif" }), error => error.stage === "request");
});

test("GIF routing requests its own configuration and never uses a static environment fallback", async () => {
  const mapper = new CoreAgentImageModelMapper({ CORE_SERVICE_URL: "https://core.example", CORE_SERVICE_TOKEN: "private",
    CORE_SERVICE: { async fetch(request) {
      assert.deepEqual(await request.json(), { outputFormat: "gif" });
      return Response.json({ managed: true, candidates: [endpoint] });
    } } });
  assert.equal((await mapper.candidates("gif")).endpoints[0].model, endpoint.model);
  const local = new CoreAgentImageModelMapper({ AGENT_IMAGE_MODEL_BASE_URL: endpoint.baseUrl, AGENT_IMAGE_MODEL_API_KEY: "private", AGENT_IMAGE_MODEL_NAME: "static" });
  assert.equal((await local.candidates("png")).endpoints.length, 1);
  assert.equal((await local.candidates("gif")).endpoints.length, 0);
});

function fixture(endpoints = [endpoint], fetcher = async () => reply()) {
  const saved = [], charged = [], formats = [];
  const service = new AgentImageService({ async candidates(format) { formats.push(format); return { managed: true, endpoints }; } },
    new OpenAiAgentImageMapper(fetcher), {
      async recordGenerated(...args) { saved.push(args); return { id: 19, url: "https://cdn.example/19.gif", contentType: "image/gif", width: 2, height: 2 }; },
      async findOwned() { return null; },
    }, { async chargeTokens(value) { charged.push(value); } });
  return { service, saved, charged, formats };
}

test("dialogue GIF generation saves original animated bytes, metadata and bills the selected model", async () => {
  const f = fixture();
  const result = await f.service.generate(42, 5, 1, { prompt: "cat waving", output_format: "gif", frame_count: 2, model: "2.6" });
  assert.deepEqual(f.formats, ["gif"]);
  assert.equal(f.saved[0][0], 42);
  assert.match(f.saved[0][1], /\.gif$/);
  assert.equal(f.saved[0][2], "image/gif");
  assert.deepEqual(f.saved[0][3], bytes);
  assert.equal(JSON.parse(f.saved[0][4]).animation.durationMs, 400);
  assert.equal(result.contentType, "image/gif");
  assert.equal(result.animation.frameCount, 2);
  assert.equal(f.charged[0].model, endpoint.model);
});

test("GIF fallback stays within animation candidates; explicit models cannot silently change", async (t) => {
  t.mock.method(console, "warn", () => {});
  const attempts = [];
  const f = fixture([endpoint, { ...endpoint, providerId: 2, model: "gpt-image-2.6-sunburst" }], async (_url, init) => {
    const model = JSON.parse(init.body).model; attempts.push(model);
    return attempts.length === 1 ? new Response(null, { status: 503 }) : reply();
  });
  await f.service.generate(42, 5, 1, { prompt: "cat", output_format: "gif" });
  assert.deepEqual(attempts, [endpoint.model, "gpt-image-2.6-sunburst"]);
  const explicit = fixture([endpoint, { ...endpoint, model: "gpt-image-2.6-sunburst" }], async (_url, init) => {
    assert.equal(JSON.parse(init.body).model, endpoint.model);
    return new Response(null, { status: 503 });
  });
  await assert.rejects(explicit.service.generate(42, 5, 1, { prompt: "cat", output_format: "gif", model: endpoint.model }), /调用失败/);
  assert.equal(explicit.saved.length, 0);
  assert.equal(explicit.charged.length, 0);
});

test("invalid or unconfigured animation requests do not generate, store or bill", async () => {
  const f = fixture([], () => { throw new Error("must not fetch"); });
  for (const input of [{ output_format: "gif", frame_count: 1 }, { output_format: "gif", frame_count: 17 },
    { output_format: "gif", frame_duration_ms: 0 }, { output_format: "gif", frame_duration_ms: 2001 },
    { frame_count: 9 }, { output_format: "webm" }, { output_format: "gif", model: 26 }]) {
    await assert.rejects(f.service.generate(42, 5, 1, { prompt: "cat", ...input }), error => error.status === 400);
  }
  await assert.rejects(f.service.generate(42, 5, 1, { prompt: "cat", output_format: "gif" }), /GIF 生成模型尚未配置/);
  const configured = fixture();
  await assert.rejects(configured.service.generate(42, 5, 1, { prompt: "cat", output_format: "gif", model: "unconfigured" }), /未配置当前图片生成能力/);
  assert.equal(f.saved.length + f.charged.length + configured.saved.length + configured.charged.length, 0);
});

test("Agent tool exposes format, explicit model and bounded animation controls", () => {
  const properties = IMAGE_GENERATION_TOOLS[0].parameters.properties;
  assert.deepEqual(properties.output_format.enum, ["png", "gif"]);
  assert.equal(properties.frame_count.maximum, 16);
  assert.equal(properties.frame_duration_ms.minimum, 20);
  assert.ok(properties.model);
});
