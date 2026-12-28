import assert from "node:assert/strict";
import test from "node:test";
import rawCoreWorker from "../.test-build/index.js";
import { workerWithAdminSettings } from "../../../scripts/admin-settings-fixture.mjs";
const coreWorker = workerWithAdminSettings(rawCoreWorker, "core");
import { signJwtToken } from "../.test-build/auth.js";
import { decryptSecret } from "../.test-build/admin.js";

const jwtSecret = "core-admin-test-secret-with-at-least-32-bytes";
const serviceToken = "core-admin-test-service-token";
const encryptionKey = Buffer.alloc(32, 7).toString("base64");

function createDb(role = "ADMIN") {
  const providers = new Map();
  const configs = new Map();
  const state = { wechat: null, virtualPay: null, nextProviderId: 1 };
  return {
    providers,
    configs,
    state,
    prepare(query) {
      let values = [];
      const sql = query.replace(/\s+/g, " ").trim();
      const statement = {
        bind(...bound) { values = bound; return statement; },
        async first() {
          if (sql.includes("FROM sys_user WHERE id = ? AND NOT EXISTS")) {
            return values[0] === 42 ? {
              id: 42, username: "admin", nickname: "Admin", email: "admin@example.com", avatar: null,
              openid: null, phoneHash: "admin-test-phone-hash", phoneMasked: "138****0042",
              role, tier: "FREE", tierExpiresAt: null, status: 1,
              createdAt: "2026-10-10T00:00:00.000Z", authVersion: 0,
            } : null;
          }
          if (sql.startsWith("SELECT id FROM model_provider WHERE name = ? COLLATE NOCASE")) {
            const row = [...providers.values()].find((provider) => provider.name.toLowerCase() === String(values[0]).toLowerCase());
            return row ? { id: row.id } : null;
          }
          if (sql.startsWith("SELECT id FROM model_provider WHERE name = ? COLLATE NOCASE AND id <> ?")) {
            const row = [...providers.values()].find((provider) => provider.id !== values[1]
              && provider.name.toLowerCase() === String(values[0]).toLowerCase());
            return row ? { id: row.id } : null;
          }
          if (sql.includes("FROM model_provider WHERE id = ?")) {
            return providers.get(Number(values[0])) ?? null;
          }
          if (sql.includes("FROM model_provider WHERE id = ? AND enabled = 1 LIMIT 1")) {
            const provider = providers.get(Number(values[0]));
            return provider?.enabled === 1 ? provider : null;
          }
          if (sql.includes("FROM feature_model_config WHERE feature_key = 'agent'")) {
            return configs.get("agent") ?? null;
          }
          if (sql.includes("INSERT INTO model_provider")) {
            const [name, vendor, baseUrl, encryptedApiKey, description, enabled, priority] = values;
            const row = {
              id: state.nextProviderId++, name, vendor, baseUrl, encryptedApiKey, description,
              enabled, priority, createdAt: "2026-10-10T00:00:00.000Z", updatedAt: "2026-10-10T00:00:00.000Z",
            };
            providers.set(row.id, row);
            return { ...row };
          }
          if (sql.includes("FROM feature_model_config WHERE feature_key = ?")) return configs.get(values[0]) ?? null;
          if (sql.includes("SELECT id FROM model_provider WHERE id = ? AND enabled = 1")) {
            const provider = providers.get(Number(values[0]));
            return provider?.enabled === 1 ? { id: provider.id } : null;
          }
          if (sql.includes("FROM wechat_credential WHERE id = 1")) return state.wechat;
          if (sql.startsWith("INSERT INTO wechat_credential")) {
            state.wechat = { appId: values[0], encrypted: values[1], encryptedAppSecret: values[1], envVersion: values[2], updatedAt: "2026-10-10T00:00:00.000Z" };
            return state.wechat;
          }
          if (sql.includes("FROM virtual_pay_settings WHERE id = 1")) return state.virtualPay;
          throw new Error(`Unexpected first query: ${sql}`);
        },
        async all() {
          if (sql.startsWith("SELECT id, name, vendor, base_url")) {
            return { results: [...providers.values()].sort((a, b) => a.priority - b.priority || a.id - b.id) };
          }
          if (sql.startsWith("SELECT feature_key AS featureKey")) return { results: [...configs.values()] };
          throw new Error(`Unexpected all query: ${sql}`);
        },
        async run() {
          if (sql.startsWith("INSERT INTO feature_model_config")) {
            const [featureKey, enabled, primaryProviderId, primaryModel, primaryApiStyle,
              fallbackProviderId, fallbackModel, fallbackApiStyle, selectableModelsJson] = values;
            configs.set(featureKey, {
              featureKey, enabled, primaryProviderId, primaryModel, primaryApiStyle,
              fallbackProviderId, fallbackModel, fallbackApiStyle, selectableModelsJson, updatedAt: "2026-10-10T00:00:00.000Z",
            });
            return { success: true, meta: { changes: 1 } };
          }
          if (sql.startsWith("INSERT INTO wechat_credential")) {
            state.wechat = { appId: values[0], encrypted: values[1], encryptedAppSecret: values[1], envVersion: values[2], updatedAt: "2026-10-10T00:00:00.000Z" };
            return { success: true, meta: { changes: 1 } };
          }
          if (sql.startsWith("DELETE FROM wechat_credential")) {
            state.wechat = null;
            return { success: true, meta: { changes: 1 } };
          }
          if (sql.startsWith("INSERT INTO virtual_pay_settings")) {
            const [enabled, offerId, encryptedAppKey, plusProductId, plusPriceCents, plusDurationDays,
              proProductId, proPriceCents, proDurationDays, ultraProductId, ultraPriceCents, ultraDurationDays] = values;
            state.virtualPay = {
              enabled, offerId, encryptedAppKey, plusProductId, plusPriceCents, plusDurationDays,
              proProductId, proPriceCents, proDurationDays, ultraProductId, ultraPriceCents, ultraDurationDays,
              updatedAt: "2026-10-10T00:00:00.000Z",
            };
            return { success: true, meta: { changes: 1 } };
          }
          if (sql.startsWith("UPDATE model_provider SET enabled")) {
            const row = providers.get(Number(values[1]));
            if (row) row.enabled = values[0];
            return { success: true, meta: { changes: row ? 1 : 0 } };
          }
          throw new Error(`Unexpected run query: ${sql}`);
        },
      };
      return statement;
    },
  };
}

function env(role = "ADMIN", overrides = {}) {
  return {
    DB: createDb(role), INTERNAL_SERVICE_TOKEN: serviceToken, JWT_SECRET: jwtSecret,
    ADMIN_MODEL_GATEWAY_ENABLED: "true", MODEL_PROVIDER_ENCRYPTION_KEY: encryptionKey,
    WECHAT_CREDENTIAL_ENCRYPTION_KEY: encryptionKey, ...overrides,
  };
}

async function request(path, options = {}) {
  const accessToken = await signJwtToken("42", jwtSecret, { role: options.role ?? "ADMIN", ver: 0, type: "access" }, 600);
  const headers = { "x-dinqor-service-token": serviceToken, authorization: `Bearer ${accessToken}` };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`https://core.test${path}`, {
    method: options.method ?? "GET", headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

test("Core admin settings reject non-admin users and keep service authentication", async () => {
  const userEnv = env("USER");
  const denied = await coreWorker.fetch(await request("/api/admin/model-providers"), userEnv);
  assert.equal(denied.status, 403);
  const missingServiceAuth = await coreWorker.fetch(new Request("https://core.test/api/admin/model-providers"), userEnv);
  assert.equal(missingServiceAuth.status, 401);
});

test("GIF admin configuration persists separately and the internal contract selects only its own candidates", async () => {
  const environment = env();
  const created = await coreWorker.fetch(await request("/api/admin/model-providers", { method: "POST", body: {
    name: "Animation", vendor: "OPENAI_COMPATIBLE", baseUrl: "https://models.example/v1", apiKey: "private-gif-key",
  } }), environment);
  assert.equal(created.status, 200);
  const providerId = (await created.json()).data.id;
  const config = { enabled: true, primaryProviderId: providerId, primaryModel: "gpt-image-2.6-flare", primaryApiStyle: "IMAGES_GENERATIONS" };
  const save = await coreWorker.fetch(await request("/api/admin/feature-model-configs/blog_agent_gif", { method: "PUT", body: config }), environment);
  assert.equal(save.status, 200);
  for (const primaryApiStyle of ["CHAT_COMPLETIONS", "CHAT_PROMPT", "RESPONSES"]) {
    const invalid = await coreWorker.fetch(await request("/api/admin/feature-model-configs/blog_agent_gif", { method: "PUT", body: { ...config, primaryApiStyle } }), environment);
    assert.equal(invalid.status, 400);
  }
  const internal = async (body, token = serviceToken) => coreWorker.fetch(new Request("https://core.test/internal/agent/image-model-config", {
    method: "POST", headers: { "content-type": "application/json", "x-dinqor-service-token": token }, body: JSON.stringify(body),
  }), environment);
  assert.equal((await internal({ outputFormat: "gif" }, "wrong")).status, 401);
  const gif = await (await internal({ outputFormat: "gif" })).json();
  assert.equal(gif.candidates[0].model, config.primaryModel);
  assert.equal(gif.candidates[0].apiKey, "private-gif-key");
  assert.deepEqual((await (await internal({})).json()).candidates, []);
  assert.equal((await internal({ outputFormat: "webm" })).status, 400);
  for (const body of [{ ...config, prompt: "cat waving", frameCount: 17 }, { ...config, prompt: "cat waving", frameDurationMs: 1 }]) {
    const response = await coreWorker.fetch(await request("/api/admin/feature-model-configs/blog_agent_gif/test", { method: "POST", body: {
      ...body, providerId, model: config.primaryModel, apiStyle: config.primaryApiStyle,
    } }), environment);
    assert.equal(response.status, 400);
  }
});

test("Image edit admin configuration falls back to IMAGES_GENERATIONS image slots when off and isolates its own candidates when enabled", async () => {
  const environment = env();
  const createdImage = await coreWorker.fetch(await request("/api/admin/model-providers", { method: "POST", body: {
    name: "StillImage", vendor: "OPENAI_COMPATIBLE", baseUrl: "https://still.example/v1", apiKey: "still-secret-key",
  } }), environment);
  const createdEdit = await coreWorker.fetch(await request("/api/admin/model-providers", { method: "POST", body: {
    name: "EditImage", vendor: "OPENAI_COMPATIBLE", baseUrl: "https://edit.example/v1", apiKey: "edit-secret-key",
  } }), environment);
  const stillProviderId = (await createdImage.json()).data.id;
  const editProviderId = (await createdEdit.json()).data.id;

  // Configure blog_agent_image with CHAT_COMPLETIONS primary + IMAGES_GENERATIONS fallback.
  const saveStill = await coreWorker.fetch(await request("/api/admin/feature-model-configs/blog_agent_image", { method: "PUT", body: {
    enabled: true,
    primaryProviderId: stillProviderId, primaryModel: "chat-draw-v1", primaryApiStyle: "CHAT_COMPLETIONS",
    fallbackProviderId: stillProviderId, fallbackModel: "gpt-image-still", fallbackApiStyle: "IMAGES_GENERATIONS",
  } }), environment);
  assert.equal(saveStill.status, 200);

  const internal = async (body) => (await coreWorker.fetch(new Request("https://core.test/internal/agent/image-model-config", {
    method: "POST", headers: { "content-type": "application/json", "x-dinqor-service-token": serviceToken }, body: JSON.stringify(body),
  }), environment)).json();

  // While blog_agent_image_edit is disabled, edit falls back only to IMAGES_GENERATIONS slots of blog_agent_image.
  const fallbackEdit = await internal({ outputFormat: "edit" });
  assert.deepEqual(fallbackEdit.candidates.map((c) => c.model), ["gpt-image-still"]);

  for (const primaryApiStyle of ["CHAT_COMPLETIONS", "CHAT_PROMPT", "RESPONSES"]) {
    const invalid = await coreWorker.fetch(await request("/api/admin/feature-model-configs/blog_agent_image_edit", { method: "PUT", body: {
      enabled: true, primaryProviderId: editProviderId, primaryModel: "gpt-image-edit-pro", primaryApiStyle,
    } }), environment);
    assert.equal(invalid.status, 400);
  }

  const saveEdit = await coreWorker.fetch(await request("/api/admin/feature-model-configs/blog_agent_image_edit", { method: "PUT", body: {
    enabled: true, primaryProviderId: editProviderId, primaryModel: "gpt-image-edit-pro", primaryApiStyle: "IMAGES_GENERATIONS",
  } }), environment);
  assert.equal(saveEdit.status, 200);

  // Once enabled, edit uses its own dedicated slot without leaking into regular still-image generation.
  const dedicatedEdit = await internal({ outputFormat: "edit" });
  assert.deepEqual(dedicatedEdit.candidates.map((c) => c.model), ["gpt-image-edit-pro"]);
  assert.equal(dedicatedEdit.candidates[0].apiKey, "edit-secret-key");
  const still = await internal({ outputFormat: "png" });
  assert.deepEqual(still.candidates.map((c) => c.model), ["chat-draw-v1", "gpt-image-still"]);
});

test("model providers encrypt keys and never return plaintext or ciphertext", async () => {
  const environment = env();
  const created = await coreWorker.fetch(await request("/api/admin/model-providers", {
    method: "POST", body: {
      name: "Primary", vendor: "openai_compatible", baseUrl: "https://models.example/v1",
      apiKey: "secret-model-key", priority: 4,
    },
  }), environment);
  assert.equal(created.status, 200);
  const payload = await created.json();
  assert.equal(payload.data.apiKeyConfigured, true);
  assert.equal(payload.data.apiKeyHint, "secr••••-key");
  assert.equal("apiKey" in payload.data, false);
  assert.equal("encryptedApiKey" in payload.data, false);
  const stored = environment.DB.providers.get(payload.data.id);
  assert.notEqual(stored.encryptedApiKey, "secret-model-key");
  assert.equal(await decryptSecret(stored.encryptedApiKey, encryptionKey), "secret-model-key");
});

test("feature model settings return stable defaults and enforce slot/provider rules", async () => {
  const environment = env();
  const list = await coreWorker.fetch(await request("/api/admin/feature-model-configs"), environment);
  const defaults = (await list.json()).data;
  assert.deepEqual(defaults.map((item) => item.featureKey), [
    "agent", "blog_agent", "blog_agent_image", "blog_agent_gif", "blog_agent_image_edit", "img2three_vision", "recitation_asr",
  ]);
  assert.equal(defaults.every((item) => item.enabled === false), true);

  environment.DB.providers.set(1, {
    id: 1, name: "Primary", vendor: "OPENAI_COMPATIBLE", baseUrl: "https://models.example/v1",
    encryptedApiKey: "encrypted", description: null, enabled: 1, priority: 0,
  });
  const incomplete = await coreWorker.fetch(await request("/api/admin/feature-model-configs/agent", {
    method: "PUT", body: { enabled: true, primaryProviderId: 1, primaryModel: "gpt-test" },
  }), environment);
  assert.equal(incomplete.status, 400);

  const duplicateSlots = await coreWorker.fetch(await request("/api/admin/feature-model-configs/agent", {
    method: "PUT", body: {
      enabled: true, primaryProviderId: 1, primaryModel: "gpt-test", primaryApiStyle: "CHAT_COMPLETIONS",
      fallbackProviderId: 1, fallbackModel: "gpt-test", fallbackApiStyle: "CHAT_COMPLETIONS",
    },
  }), environment);
  assert.equal(duplicateSlots.status, 400);

  const saved = await coreWorker.fetch(await request("/api/admin/feature-model-configs/agent", {
    method: "PUT", body: {
      enabled: true, primaryProviderId: 1, primaryModel: "gpt-test", primaryApiStyle: "CHAT_COMPLETIONS",
    },
  }), environment);
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).data.primaryModel, "gpt-test");
});

test("WeChat and virtual-pay settings encrypt credentials and return configured flags only", async () => {
  const environment = env();
  const savedWechat = await coreWorker.fetch(await request("/api/admin/wechat-credential", {
    method: "PUT", body: { appId: "mini-app-id", appSecret: "mini-app-secret" },
  }), environment);
  assert.equal(savedWechat.status, 200);
  const wechatPayload = (await savedWechat.json()).data;
  assert.equal(wechatPayload.secretConfigured, true);
  assert.equal(wechatPayload.secretHint, "mini••••cret");
  assert.equal("appSecret" in wechatPayload, false);
  assert.equal(await decryptSecret(environment.DB.state.wechat.encrypted, encryptionKey), "mini-app-secret");

  const initialPay = await coreWorker.fetch(await request("/api/admin/virtual-pay-settings"), environment);
  assert.deepEqual((await initialPay.json()).data.plus, { productId: "", priceCents: 0, durationDays: 30 });
  const savedPay = await coreWorker.fetch(await request("/api/admin/virtual-pay-settings", {
    method: "PUT", body: {
      enabled: true, offerId: "offer", appKey: "virtual-pay-secret",
      plus: { productId: "plus", priceCents: 100, durationDays: 30 },
      pro: { productId: "pro", priceCents: 200, durationDays: 30 },
      ultra: { productId: "ultra", priceCents: 300, durationDays: 30 },
    },
  }), environment);
  assert.equal(savedPay.status, 200);
  const payPayload = (await savedPay.json()).data;
  assert.equal(payPayload.appKeyConfigured, true);
  assert.equal(payPayload.appKeyHint, "virt••••cret");
  assert.equal("appKey" in payPayload, false);
  assert.equal(await decryptSecret(environment.DB.state.virtualPay.encryptedAppKey, encryptionKey), "virtual-pay-secret");
});

test("model gateway admin APIs remain disabled unless explicitly enabled", async () => {
  const environment = env("ADMIN", { ADMIN_MODEL_GATEWAY_ENABLED: "false" });
  const response = await coreWorker.fetch(await request("/api/admin/model-providers"), environment);
  assert.equal(response.status, 503);
});

test("Agent receives decrypted model candidates only through the protected Core contract", async () => {
  const environment = env();
  environment.DB.providers.set(1, {
    id: 1, name: "Primary", vendor: "OPENAI_COMPATIBLE", baseUrl: "https://models.example/v1",
    encryptedApiKey: null, description: null, enabled: 1, priority: 0,
  });
  const encrypted = await coreWorker.fetch(await request("/api/admin/model-providers", {
    method: "POST", body: {
      name: "Agent provider", vendor: "openai_compatible", baseUrl: "https://models.example/v1",
      apiKey: "agent-model-secret",
    },
  }), environment);
  assert.equal(encrypted.status, 200);
  const providerId = (await encrypted.json()).data.id;
  environment.DB.configs.set("agent", {
    enabled: 1, primaryProviderId: providerId, primaryModel: "test-model",
    primaryApiStyle: "CHAT_COMPLETIONS", fallbackProviderId: null, fallbackModel: null,
    fallbackApiStyle: null,
  });

  const blocked = await coreWorker.fetch(new Request("https://core.test/internal/agent/model-config", {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  }), environment);
  assert.equal(blocked.status, 401);

  const response = await coreWorker.fetch(new Request("https://core.test/internal/agent/model-config", {
    method: "POST", headers: {
      "content-type": "application/json", "x-dinqor-service-token": serviceToken,
    }, body: "{}",
  }), environment);
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.managed, true);
  assert.deepEqual(payload.candidates, [{
    providerId, baseUrl: "https://models.example/v1", apiKey: "agent-model-secret",
    model: "test-model", apiStyle: "CHAT_COMPLETIONS",
  }]);

  environment.DB.configs.set("blog_agent_image", {
    enabled: 1, primaryProviderId: providerId, primaryModel: "image-model",
    primaryApiStyle: "IMAGES_GENERATIONS", fallbackProviderId: null, fallbackModel: null,
    fallbackApiStyle: null,
  });
  const imageResponse = await coreWorker.fetch(new Request("https://core.test/internal/agent/image-model-config", {
    method: "POST", headers: {
      "content-type": "application/json", "x-dinqor-service-token": serviceToken,
    }, body: "{}",
  }), environment);
  assert.equal(imageResponse.status, 200);
  const imagePayload = await imageResponse.json();
  assert.equal(imagePayload.managed, true);
  assert.deepEqual(imagePayload.candidates, [{
    providerId, baseUrl: "https://models.example/v1", apiKey: "agent-model-secret",
    model: "image-model", apiStyle: "IMAGES_GENERATIONS",
  }]);
});


test("admin model probes authenticate and validate drafts before calling upstream", async () => {
  for (const path of ["/api/admin/model-providers/test", "/api/admin/model-providers/test-image-edit", "/api/admin/feature-model-configs/agent/test"]) {
    const denied = await coreWorker.fetch(await request(path, { method: "POST", body: {}, role: "USER" }), env("USER"));
    assert.equal(denied.status, 403);
    const unavailable = await coreWorker.fetch(await request(path, { method: "POST", body: {} }), env("ADMIN", { ADMIN_MODEL_GATEWAY_ENABLED: "false" }));
    assert.equal(unavailable.status, 503);
    const invalid = await coreWorker.fetch(await request(path, { method: "POST", body: {} }), env());
    assert.equal(invalid.status, 400);
  }
  const badStyle = await coreWorker.fetch(await request("/api/admin/feature-model-configs/agent/test", {
    method: "POST", body: { providerId: 1, model: "m", apiStyle: "IMAGES_GENERATIONS" },
  }), env());
  assert.equal(badStyle.status, 400);
  const missing = await coreWorker.fetch(await request("/api/admin/feature-model-configs/agent/test", {
    method: "POST", body: { providerId: 99, model: "m", apiStyle: "RESPONSES", prompt: "Hello" },
  }), env());
  assert.equal((await missing.json()).data.reason, "provider_missing");
});


test("admin test chat requires a user prompt and exposes a redacted upstream 400 diagnostic", async (t) => {
  const environment = env();
  const create = await coreWorker.fetch(await request("/api/admin/model-providers", {
    method: "POST", body: { name: "Test chat provider", vendor: "OPENAI_COMPATIBLE", baseUrl: "https://models.example/v1", apiKey: "admin-test-key" },
  }), environment);
  const providerId = (await create.json()).data.id;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    calls++;
    assert.equal(JSON.parse(init.body).prompt, "My image prompt");
    return new Response(JSON.stringify({ error: { message: "Unsupported parameter size for admin-test-key", code: "unsupported_parameter", param: "size" } }), { status: 400, headers: { "content-type": "application/json" } });
  });
  const payload = { providerId, model: "image-model", apiStyle: "IMAGES_GENERATIONS" };
  const missingPrompt = await coreWorker.fetch(await request("/api/admin/feature-model-configs/blog_agent_image/test", { method: "POST", body: payload }), environment);
  assert.equal(missingPrompt.status, 400);
  assert.equal(calls, 0);
  const response = await coreWorker.fetch(await request("/api/admin/feature-model-configs/blog_agent_image/test", { method: "POST", body: { ...payload, prompt: "My image prompt" } }), environment);
  const body = await response.json();
  assert.equal(body.message, "测试未通过");
  assert.equal(body.data.error.param, "size");
  assert.match(body.data.error.message, /Unsupported parameter size/);
  assert.equal(JSON.stringify(body).includes("admin-test-key"), false);
  assert.equal(calls, 1);
  assert.equal(environment.DB.configs.size, 0);
});

test("admin image edit probe uses saved provider credentials and posts to /images/edits", async (t) => {
  const environment = env();
  const created = await coreWorker.fetch(await request("/api/admin/model-providers", { method: "POST", body: {
    name: "Image edit provider", vendor: "OPENAI_COMPATIBLE", baseUrl: "https://models.example/v1", apiKey: "image-edit-secret",
  } }), environment);
  const providerId = (await created.json()).data.id;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls++;
    assert.equal(url, "https://models.example/v1/images/edits");
    assert.equal(init.headers.authorization, "Bearer image-edit-secret");
    assert.ok(init.body instanceof FormData);
    assert.equal(init.body.get("model"), "gpt-image-2.5-flare");
    return new Response(JSON.stringify({ data: [{ b64_json: "iVBOR" }] }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const response = await coreWorker.fetch(await request("/api/admin/model-providers/test-image-edit", { method: "POST", body: {
    providerId, model: "gpt-image-2.5-flare", apiKey: "client-key-must-be-ignored", baseUrl: "https://attacker.example/v1",
  } }), environment);
  const body = await response.json();
  assert.equal(body.message, "测试通过");
  assert.equal(body.data.endpoint, "/images/edits");
  assert.deepEqual(body.data.output.images, ["data:image/png;base64,iVBOR"]);
  assert.equal(JSON.stringify(body).includes("image-edit-secret"), false);
  assert.equal(JSON.stringify(body).includes("client-key-must-be-ignored"), false);
  assert.equal(calls, 1);
});

test("admin image edit probe forwards the uploaded page, mask and prompt", async (t) => {
  const environment = env();
  const created = await coreWorker.fetch(await request("/api/admin/model-providers", { method: "POST", body: {
    name: "Uploaded page provider", vendor: "OPENAI_COMPATIBLE", baseUrl: "https://models.example/v1", apiKey: "uploaded-page-secret",
  } }), environment);
  const providerId = (await created.json()).data.id;
  const page = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
  const mask = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==";
  let seen = null;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://models.example/v1/images/edits");
    assert.ok(init.body instanceof FormData);
    seen = {
      prompt: init.body.get("prompt"),
      imageSize: init.body.get("image").size,
      maskSize: init.body.get("mask").size,
      imageType: init.body.get("image").type,
    };
    return new Response(JSON.stringify({ data: [{ b64_json: "iVBOR" }] }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const response = await coreWorker.fetch(await request("/api/admin/model-providers/test-image-edit", { method: "POST", body: {
    providerId, model: "gpt-image-2.5-flare", image: page, mask, prompt: "Erase every red mark on the page.",
  } }), environment);
  const body = await response.json();
  assert.equal(body.message, "测试通过");
  assert.equal(seen.prompt, "Erase every red mark on the page.");
  assert.equal(seen.imageSize, 16);
  assert.equal(seen.maskSize, 16);
  assert.equal(seen.imageType, "image/png");
  assert.equal(JSON.stringify(body).includes("uploaded-page-secret"), false);
});

test("admin image edit probe rejects an image without its mask", async () => {
  const response = await coreWorker.fetch(await request("/api/admin/model-providers/test-image-edit", { method: "POST", body: {
    providerId: 1, model: "gpt-image-2.5-flare", image: "data:image/png;base64,iVBORw0KGgo=",
  } }), env());
  assert.equal(response.status, 400);
  const bad = await coreWorker.fetch(await request("/api/admin/model-providers/test-image-edit", { method: "POST", body: {
    providerId: 1, model: "gpt-image-2.5-flare", image: "not-a-data-url", mask: "data:image/png;base64,iVBORw0KGgo=",
  } }), env());
  assert.equal(bad.status, 400);
});

test("admin test chat rejects invalid history, token limits and missing vision image", async () => {
  for (const extra of [{ messages: [{ role: "system", content: "untrusted" }] }, { maxOutputTokens: 0 }, { imageSize: "bad" }]) {
    const response = await coreWorker.fetch(await request("/api/admin/feature-model-configs/agent/test", { method: "POST", body: { providerId: 1, model: "m", apiStyle: "RESPONSES", prompt: "Hello", ...extra } }), env());
    assert.equal(response.status, 400);
  }
  const response = await coreWorker.fetch(await request("/api/admin/feature-model-configs/img2three_vision/test", { method: "POST", body: { providerId: 1, model: "m", apiStyle: "RESPONSES", prompt: "What is in this image?" } }), env());
  assert.equal(response.status, 400);
});


test("WeChat environment updates require admin, validate enum, and preserve the existing AppSecret", async () => {
  const environment = env();
  const put = body => request("/api/admin/wechat-credential", { method: "PUT", body });
  let response = await coreWorker.fetch(await put({ appId: "wx-test", appSecret: "secret", envVersion: "trial" }), environment);
  assert.equal(response.status, 200);
  const ciphertext = environment.DB.state.wechat.encrypted;
  response = await coreWorker.fetch(await put({ appId: "wx-test", envVersion: "release" }), environment);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.envVersion, "release");
  assert.equal(environment.DB.state.wechat.encrypted, ciphertext);
  response = await coreWorker.fetch(await request("/api/admin/wechat-credential"), environment);
  assert.equal((await response.json()).data.envVersion, "release");
  response = await coreWorker.fetch(await put({ appId: "wx-test", envVersion: "invalid" }), environment);
  assert.equal(response.status, 400);
  response = await coreWorker.fetch(await put({ appId: "wx-other", envVersion: "trial" }), environment);
  assert.equal(response.status, 400);
  response = await coreWorker.fetch(await put({ appId: "wx-test", envVersion: "trial" }), env("USER"));
  assert.equal(response.status, 403);
});

test("per-model effort overrides survive admin save and reach the active candidate and catalog", async () => {
  const environment = env();
  const created = await coreWorker.fetch(await request("/api/admin/model-providers", {
    method: "POST", body: {name:"Provider", vendor:"openai_compatible", baseUrl:"https://models.example/v1", apiKey:"test-key"},
  }), environment);
  const primaryProviderId = (await created.json()).data.id;
  const save = async reasoningEfforts => coreWorker.fetch(await request("/api/admin/feature-model-configs/agent", {
    method:"PUT", body:{enabled:true, primaryProviderId, primaryModel:"custom", primaryApiStyle:"RESPONSES",
      selectableModels:[
        {model:"custom",primaryProviderId,reasoningEfforts},
        {model:"gpt-6-luna",primaryProviderId},
        {model:"gpt-6.3-astra",primaryProviderId,primaryApiStyle:"CHAT_COMPLETIONS"},
      ]},
  }),environment);
  assert.equal((await save(["ultra"])).status,400);
  assert.equal((await save(["high","high"])).status,400);
  const saved = await save(["low","max"]);
  assert.equal(saved.status,200);
  assert.deepEqual((await saved.json()).data.selectableModels[0].reasoningEfforts,["low","max"]);
  const response = await coreWorker.fetch(new Request("https://core.test/internal/agent/model-config", {
    method:"POST", headers:{"content-type":"application/json","x-dinqor-service-token":serviceToken}, body:"{}",
  }),environment);
  const {availableModels,candidates} = await response.json();
  assert.deepEqual(availableModels.map(m=>m.reasoningEfforts.length),[2,6,4]);
  assert.deepEqual(candidates[0].reasoningEfforts,["low","max"]);
});
