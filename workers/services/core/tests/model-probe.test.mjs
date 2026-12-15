import assert from "node:assert/strict";
import test from "node:test";
import { HttpModelProbeMapper } from "../.test-build/mappers/http-model-probe-mapper.js";
import { ModelProbeService } from "../.test-build/services/model-probe-service.js";
import { ModelProviderService } from "../.test-build/services/model-provider-service.js";
import { encryptSecret } from "../.test-build/services/secret-service.js";

const input = { baseUrl: "https://models.example/v1", apiKey: "test-secret", prompt: "Explain this model test." };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

test("GIF probe sends native animation parameters and only accepts an actual animated GIF", async () => {
  const animated = "R0lGODlhAgACAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAFAAAACwAAAAAAgACAAAIBgABCAQQEAAh+QQBFAABACwAAAAAAgACAIEAAP8AAAAAAAAAAAAIBgABCAQQEAA7";
  const mapper = new HttpModelProbeMapper(async (url, init) => {
    assert.ok(url.endsWith("/images/generations"));
    assert.deepEqual(JSON.parse(init.body), { model: "gpt-image-2.6-flare", prompt: input.prompt, n: 1,
      size: "auto", output_format: "gif", frame_count: 2, frame_duration_ms: 200 });
    return json({ data: [{ b64_json: animated }] });
  });
  const gifInput = { ...input, model: "gpt-image-2.6-flare", apiStyle: "IMAGES_GENERATIONS", featureKey: "blog_agent_gif", frameCount: 2, frameDurationMs: 200 };
  const result = await mapper.probe(gifInput);
  assert.equal(result.ok, true);
  assert.equal(result.output.images[0], `data:image/gif;base64,${animated}`);
  for (const data of [{ b64_json: "iVBOR" }, { url: "https://cdn.example/static.gif" }, { b64_json: "R0lGODlh", output_format: "gif" }]) {
    assert.equal((await new HttpModelProbeMapper(async () => json({ data: [data] })).probe(gifInput)).ok, false);
  }
});

test("provider probe validates models response and does not follow redirects", async () => {
  const mapper = new HttpModelProbeMapper(async (url, init) => {
    assert.equal(url, "https://models.example/v1/models");
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers.authorization, "Bearer test-secret");
    return json({ data: [] });
  });
  const result = await mapper.probe(input);
  assert.equal(result.ok, true);
  assert.equal(result.reason, "success");
  assert.equal(JSON.stringify(result).includes("test-secret"), false);
});

test("probes reject local URLs, embedded credentials and malformed addresses before fetching", async () => {
  const mapper = new HttpModelProbeMapper(() => { throw new Error("must not call upstream"); });
  for (const baseUrl of ["http://public.example", "https://127.0.0.1", "https://[::1]", "https://localhost", "https://foo.local", "https://user:pass@public.example", "https://public.example?q=secret", "invalid"]) {
    assert.equal((await mapper.probe({ ...input, baseUrl })).reason, "invalid_url");
  }
});

test("model probes use the selected protocol and require actual text output", async () => {
  for (const apiStyle of ["RESPONSES", "CHAT_COMPLETIONS"]) {
    const mapper = new HttpModelProbeMapper(async (url, init) => {
      assert.ok(url.endsWith(apiStyle === "RESPONSES" ? "/responses" : "/chat/completions"));
      const payload = JSON.parse(init.body);
      assert.equal(payload.model, "test-model");
      assert.equal(payload.stream, false);
      return json(apiStyle === "RESPONSES" ? { status: "completed", output: [{ content: [{ type: "output_text", text: "OK" }] }] } : { choices: [{ message: { content: "OK" } }] });
    });
    assert.equal((await mapper.probe({ ...input, model: "test-model", apiStyle, featureKey: "agent" })).ok, true);
  }
  for (const body of [{}, { choices: [] }, { error: { message: "test-secret" } }]) {
    const result = await new HttpModelProbeMapper(async () => json(body)).probe({ ...input, model: "m", apiStyle: "CHAT_COMPLETIONS" });
    assert.equal(result.ok, false);
    assert.equal(result.reason, body.error ? "upstream_error" : "invalid_response");
  }
});

test("model probe accepts gateway-compatible chat response text shapes", async () => {
  for (const body of [
    { choices: [{ text: "OK" }] },
    { response: "OK" },
    { data: { choices: [{ message: { content: "OK" } }] } },
  ]) {
    const result = await new HttpModelProbeMapper(async () => json(body)).probe({
      ...input, model: "m", apiStyle: "CHAT_COMPLETIONS",
    });
    assert.equal(result.ok, true, JSON.stringify(body));
    assert.equal(result.output.text, "OK");
  }
});

test("vision probe includes image input and image probes reject text-only replies", async () => {
  const vision = new HttpModelProbeMapper(async (_url, init) => {
    const payload = JSON.parse(init.body);
    assert.equal(payload.messages[0].content[1].type, "image_url");
    return json({ choices: [{ message: { content: "A white image" } }] });
  });
  assert.equal((await vision.probe({ ...input, model: "vision", apiStyle: "CHAT_COMPLETIONS", featureKey: "img2three_vision", imageDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFElEQVR4nGP4TyJgGNUwqmH4agAAr639H708R/EAAAAASUVORK5CYII=" })).ok, true);
  for (const apiStyle of ["IMAGES_GENERATIONS", "CHAT_COMPLETIONS", "CHAT_PROMPT"]) {
    const textOnly = new HttpModelProbeMapper(async () => json({ choices: [{ message: { content: "OK" } }] }));
    assert.equal((await textOnly.probe({ ...input, model: "image", apiStyle, featureKey: "blog_agent_image" })).ok, false);
    const images = new HttpModelProbeMapper(async () => json({ data: [{ b64_json: "iVBOR" }] }));
    assert.equal((await images.probe({ ...input, model: "image", apiStyle, featureKey: "blog_agent_image" })).ok, true);
  }
});

test("probe normalizes upstream failures without disclosing response bodies", async () => {
  for (const [status, reason] of [[401, "authentication"], [403, "authentication"], [404, "not_found"], [429, "rate_limited"], [500, "upstream_error"], [302, "upstream_error"]]) {
    const result = await new HttpModelProbeMapper(async () => json({ message: "test-secret" }, status)).probe(input);
    assert.equal(result.reason, reason);
    assert.equal(result.upstreamStatus, status);
    assert.equal(JSON.stringify(result).includes("test-secret"), false);
  }
  assert.equal((await new HttpModelProbeMapper(async () => new Response("<html>OK</html>")).probe(input)).reason, "invalid_response");
  assert.equal((await new HttpModelProbeMapper(async () => { throw new Error("secret-host"); }).probe(input)).reason, "connection");
});

test("probe classifies WAF and security-policy 403 responses separately from authentication errors", async () => {
  const securityPolicy = await new HttpModelProbeMapper(async () => new Response(JSON.stringify({
    error: { message: "Request denied by a security policy (403). Contact support and provide the request ID for help. (IP: 2a06:98c0:3600::103)" },
  }), { status: 403, headers: { "content-type": "application/json", "x-oneapi-request-id": "MA20261211065127" } })).probe(input);
  assert.equal(securityPolicy.ok, false);
  assert.equal(securityPolicy.reason, "security_blocked");
  assert.equal(securityPolicy.upstreamStatus, 403);
  assert.equal(securityPolicy.error.requestId, "MA20261211065127");

  const cfChallenge = await new HttpModelProbeMapper(async () => new Response("<html>Attention Required! | Cloudflare</html>", {
    status: 403,
    headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
  })).probe(input);
  assert.equal(cfChallenge.ok, false);
  assert.equal(cfChallenge.reason, "security_blocked");
  assert.equal(cfChallenge.upstreamStatus, 403);

  const keyForbidden = await new HttpModelProbeMapper(async () => json({ error: { message: "Model permission denied for this API key" } }, 403)).probe(input);
  assert.equal(keyForbidden.reason, "authentication");
});

test("saved provider key is reused while draft URL and key overrides are never persisted", async () => {
  const encryptionKey = Buffer.alloc(32, 9).toString("base64");
  const encryptedApiKey = await encryptSecret("saved-key", encryptionKey);
  const provider = { id: 1, enabled: 1, baseUrl: input.baseUrl, encryptedApiKey };
  const providers = new ModelProviderService({ findProvider: async () => provider });
  const calls = [];
  const service = new ModelProbeService(providers, { probe: async (value) => { calls.push(value); return { ok: true, reason: "success", latencyMs: 1 }; } });
  await service.test({ providerId: 1 }, encryptionKey);
  await service.test({ providerId: 1, apiKey: "draft-key", baseUrl: "https://draft.example/v1" }, encryptionKey);
  assert.equal(calls[0].apiKey, "saved-key");
  assert.equal(calls[1].apiKey, "draft-key");
  assert.equal(calls[1].baseUrl, "https://draft.example/v1");
  assert.equal(provider.baseUrl, input.baseUrl);
  assert.equal(provider.encryptedApiKey, encryptedApiKey);
});

test("ASR probe explicitly requires real audio instead of reporting a false success", async () => {
  const mapper = new HttpModelProbeMapper(() => { throw new Error("must not call upstream"); });
  const result = await mapper.probe({ ...input, featureKey: "recitation_asr", apiStyle: "DASHSCOPE_ASR", model: "paraformer-v2" });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "audio_required");
});


test("administrator prompts and successful conversation history reach the selected protocol unchanged", async () => {
  const messages = [{ role: "user", content: "First question" }, { role: "assistant", content: "First answer" }];
  for (const apiStyle of ["RESPONSES", "CHAT_COMPLETIONS"]) {
    const mapper = new HttpModelProbeMapper(async (_url, init) => {
      const payload = JSON.parse(init.body);
      assert.deepEqual(apiStyle === "RESPONSES" ? payload.input : payload.messages, [...messages, { role: "user", content: "My own follow-up" }]);
      assert.equal(payload.max_tokens, undefined);
      assert.equal(payload.max_completion_tokens, undefined);
      assert.equal(payload.max_output_tokens, undefined);
      return json(apiStyle === "RESPONSES" ? { output_text: "The actual answer" } : { choices: [{ message: { content: "The actual answer" } }] });
    });
    const result = await mapper.probe({ ...input, model: "chosen-model", featureKey: "agent", apiStyle, prompt: "My own follow-up", messages });
    assert.equal(result.output.text, "The actual answer");
  }
});

test("model requests require an explicit prompt and never invent a test generation", async () => {
  let calls = 0;
  const mapper = new HttpModelProbeMapper(async () => { calls++; return json({}); });
  const result = await mapper.probe({ ...input, prompt: "", model: "image", featureKey: "blog_agent_image", apiStyle: "IMAGES_GENERATIONS" });
  assert.equal(result.reason, "prompt_required");
  assert.equal(calls, 0);
});

test("image prompt is provided by the administrator and optional parameters are omitted by default", async () => {
  const mapper = new HttpModelProbeMapper(async (_url, init) => {
    const payload = JSON.parse(init.body);
    assert.equal(payload.prompt, "A red train in the snow");
    assert.equal(payload.size, undefined);
    assert.equal(payload.response_format, undefined);
    return json({ data: [{ url: "https://images.example/result.png" }] });
  });
  const result = await mapper.probe({ ...input, model: "image-model", featureKey: "blog_agent_image", apiStyle: "IMAGES_GENERATIONS", prompt: "A red train in the snow" });
  assert.deepEqual(result.output.images, ["https://images.example/result.png"]);
});

test("HTTP 400 retains useful provider diagnostics but redacts keys and excludes raw payloads and stacks", async () => {
  const mapper = new HttpModelProbeMapper(async () => new Response(JSON.stringify({
    error: { message: "response_format is unsupported; key=test-secret; Authorization: Bearer another-private-token", code: "unsupported_parameter", type: "invalid_request_error", param: "response_format", stack: "private stack" },
    private: "must never be returned",
  }), { status: 400, headers: { "content-type": "application/json", "x-request-id": "req_400_example" } }));
  const result = await mapper.probe({ ...input, model: "image-model", featureKey: "blog_agent_image", apiStyle: "IMAGES_GENERATIONS" });
  assert.equal(result.ok, false);
  assert.equal(result.upstreamStatus, 400);
  assert.equal(result.error.code, "unsupported_parameter");
  assert.equal(result.error.param, "response_format");
  assert.equal(result.error.type, "invalid_request_error");
  assert.equal(result.error.requestId, "req_400_example");
  assert.match(result.error.message, /response_format is unsupported/);
  assert.equal(JSON.stringify(result).includes("test-secret"), false);
  assert.equal(JSON.stringify(result).includes("another-private-token"), false);
  assert.equal(JSON.stringify(result).includes("private stack"), false);
  assert.equal(JSON.stringify(result).includes("must never be returned"), false);
});

test("oversized provider responses are cancelled rather than buffered indefinitely", async () => {
  let cancelled = false;
  const mapper = new HttpModelProbeMapper(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(20 * 1024 * 1024 + 1)); },
    cancel() { cancelled = true; },
  })));
  const result = await mapper.probe(input);
  assert.equal(result.reason, "response_too_large");
  assert.equal(cancelled, true);
});

test("image edit probe posts a fixed image and mask to /images/edits", async () => {  const mapper = new HttpModelProbeMapper(async (url, init) => {
    assert.ok(url.endsWith("/v1/images/edits"));
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers.authorization, "Bearer test-secret");
    assert.equal(init.headers["content-type"], undefined);
    assert.ok(init.body instanceof FormData);
    assert.equal(init.body.get("model"), "image-edit-model");
    assert.equal(init.body.get("n"), "1");
    assert.match(String(init.body.get("prompt")), /Remove the red square/);
    assert.equal(init.body.get("image").name, "probe.png");
    assert.ok(init.body.get("image").size > 100);
    assert.equal(init.body.get("mask").name, "mask.png");
    assert.ok(init.body.get("mask").size > 100);
    return json({ data: [{ b64_json: "iVBOR" }] });
  });
  const result = await mapper.probeImageEdit({ ...input, model: "image-edit-model" });
  assert.equal(result.ok, true);
  assert.equal(result.endpoint, "/images/edits");
  assert.deepEqual(result.output.images, ["data:image/png;base64,iVBOR"]);
});

test("image edit probe reports missing endpoints and responses that contain no image", async () => {
  const notFound = await new HttpModelProbeMapper(async () => json({ error: { message: "not found" } }, 404)).probeImageEdit({ ...input, model: "m" });
  assert.equal(notFound.reason, "not_found");
  assert.equal(notFound.upstreamStatus, 404);
  assert.equal(notFound.endpoint, "/images/edits");
  const empty = await new HttpModelProbeMapper(async () => json({ data: [] })).probeImageEdit({ ...input, model: "m" });
  assert.equal(empty.reason, "invalid_response");
  for (const value of ["http://models.example/v1", "https://127.0.0.1/v1"]) {
    assert.equal((await new HttpModelProbeMapper(() => { throw new Error("must not call upstream"); }).probeImageEdit({ ...input, baseUrl: value, model: "m" })).reason, "invalid_url");
  }
});

test("image edit probe sends both images[].image_url and image fields for two-layer relays", async () => {
  // Mirrors a new-api relay observed in production: the outer gateway rejects any body
  // without images[].image_url, and the inner service rejects any body without a raw-base64
  // image field. Only a body carrying both passes.
  const seen = [];
  const mapper = new HttpModelProbeMapper(async (url, init) => {
    assert.ok(url.endsWith("/v1/images/edits"));
    if (init.body instanceof FormData) {
      seen.push("multipart");
      return json({ error: { message: "Invalid image data.", code: "invalid_image_file", param: "images[0].image_url" } }, 400);
    }
    assert.equal(init.headers["content-type"], "application/json");
    const body = JSON.parse(init.body);
    assert.equal(body.model, "image-edit-model");
    assert.equal(body.n, 1);
    const hasImagesUrl = Array.isArray(body.images) && typeof body.images[0]?.image_url === "string";
    const hasImage = typeof body.image === "string" || Array.isArray(body.image);
    if (!hasImagesUrl) { seen.push("missing_images_url"); return json({ error: { message: "images[].image_url is required", type: "invalid_request_error" } }, 400); }
    if (!hasImage) { seen.push("missing_image"); return json({ error: { message: "image must be a base64 string or an array of base64 strings", type: "new_api_error" } }, 400); }
    seen.push(Array.isArray(body.image) ? "images_and_image_array" : "images_and_image_b64");
    if (typeof body.image === "string") assert.ok(body.image.length > 100 && !body.image.startsWith("data:"));
    if (Array.isArray(body.image)) assert.equal(body.image.length, 1);
    return json({ data: [{ b64_json: "iVBOR" }] });
  });
  const result = await mapper.probeImageEdit({ ...input, model: "image-edit-model" });
  assert.deepEqual(seen, ["multipart", "images_and_image_b64"]);
  assert.equal(result.ok, true);
  assert.equal(result.reason, "success");
  assert.deepEqual(result.output.images, ["data:image/png;base64,iVBOR"]);
});

test("image edit probe reports both attempts when no format succeeds", async () => {
  let calls = 0;
  const mapper = new HttpModelProbeMapper(async () => {
    calls += 1;
    return json({ error: { message: "bad", code: "invalid_image_file" } }, 400);
  });
  const result = await mapper.probeImageEdit({ ...input, model: "m" });
  assert.equal(calls, 2);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "upstream_error");
  assert.equal(result.upstreamStatus, 400);
  const attempts = JSON.parse(result.rawResponse);
  assert.deepEqual(attempts.map((a) => a.style), ["multipart", "images_and_image_b64"]);
  assert.equal(attempts[0].error.code, "invalid_image_file");
});

test("image edit probe stops after authentication failure without trying other formats", async () => {
  let calls = 0;
  const mapper = new HttpModelProbeMapper(async () => {
    calls += 1;
    return json({ error: { message: "unauthorized" } }, 401);
  });
  const result = await mapper.probeImageEdit({ ...input, model: "m" });
  assert.equal(calls, 1);
  assert.equal(result.reason, "authentication");
});

test("provider timeouts are reported and release their timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const mapper = new HttpModelProbeMapper((_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  }));
  const pending = mapper.probe(input);
  t.mock.timers.tick(60_000);
  assert.equal((await pending).reason, "timeout");
});

test("image edit probe forwards a caller-supplied page, mask and prompt", async () => {
  const page = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
  const mask = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
  const mapper = new HttpModelProbeMapper(async (_url, init) => {
    assert.ok(init.body instanceof FormData);
    assert.equal(init.body.get("prompt"), "Erase every red mark on the page.");
    const image = init.body.get("image");
    const maskFile = init.body.get("mask");
    assert.equal(image.type, "image/jpeg");
    assert.equal(image.size, 10);
    assert.equal(maskFile.type, "image/png");
    assert.equal(maskFile.size, 16);
    return json({ data: [{ b64_json: "iVBOR" }] });
  });
  const result = await mapper.probeImageEdit({
    ...input,
    model: "image-edit-model",
    imageDataUrl: page,
    maskDataUrl: mask,
    editPrompt: "Erase every red mark on the page.",
  });
  assert.equal(result.ok, true);
});

test("image edit probe keeps the built-in pair when only a mask is supplied", async () => {
  const mask = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
  const mapper = new HttpModelProbeMapper(async (_url, init) => {
    assert.ok(init.body.get("image").size > 100);
    assert.equal(init.body.get("mask").size, 16);
    assert.match(String(init.body.get("prompt")), /Remove the red square/);
    return json({ data: [{ b64_json: "iVBOR" }] });
  });
  assert.equal((await mapper.probeImageEdit({ ...input, model: "m", maskDataUrl: mask })).ok, true);
});
