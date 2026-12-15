import assert from "node:assert/strict";
import test from "node:test";
import { testD1 } from "../../../scripts/test-d1.mjs";
import { D1ModelProviderMapper } from "../.test-build/mappers/d1-model-provider-mapper.js";
import { HttpModelProviderBalanceMapper } from "../.test-build/mappers/http-model-provider-balance-mapper.js";
import { ModelProviderService } from "../.test-build/services/model-provider-service.js";
import { ModelProviderBalanceService } from "../.test-build/services/model-provider-balance-service.js";
import { handleAdminSettingsRequest } from "../.test-build/admin.js";

const TEST_KEY = Buffer.alloc(32, 9).toString("base64");

test("HttpModelProviderBalanceMapper queries New API / okinto balance via panel token and detects missing profile:read scope", async () => {
  const seenHeaders = [];
  const mapper = new HttpModelProviderBalanceMapper(async (url, init) => {
    const u = String(url);
    seenHeaders.push({ url: u, headers: init?.headers });
    if (u.endsWith("/api/status")) {
      return new Response(JSON.stringify({ data: { quota_per_unit: 500000, display_in_currency: true } }), { status: 200 });
    }
    if (u.endsWith("/api/user/self")) {
      const auth = String(init?.headers?.Authorization ?? "");
      if (auth.includes("wallet_only")) {
        return new Response(JSON.stringify({
          code: "ACCESS_TOKEN_SCOPE_DENIED",
          message: "The access token lacks the required permission: profile:read",
          message_params: { scope: "profile:read" },
          success: false,
        }), { status: 403 });
      }
      return new Response(JSON.stringify({
        success: true,
        data: { quota: 57310000, used_quota: 292690000, request_count: 8502 },
      }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });

  const ok = await mapper.query({
    baseUrl: "https://api.okinto.com/v1",
    balanceProvider: "NEW_API",
    balanceToken: "nap_test_valid_token_1234",
    balanceUserId: "3562",
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.currency, "USD");
  assert.equal(ok.remaining, 114.62);
  assert.equal(ok.used, 585.38);
  assert.equal(ok.total, 700);
  assert.equal(ok.requestCount, 8502);
  assert.equal(seenHeaders.find((h) => h.url.endsWith("/api/user/self")).headers["New-Api-User"], "3562");

  const denied = await mapper.query({
    baseUrl: "https://api.okinto.com/v1",
    balanceProvider: "NEW_API",
    balanceToken: "nap_wallet_only_9999",
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, "scope_denied");
  assert.match(denied.message, /profile:read/);
  assert.equal(denied.message.includes("nap_wallet_only_9999"), false);
});

test("HttpModelProviderBalanceMapper supports DeepSeek, OpenRouter, Moonshot and SiliconFlow", async () => {
  const mapper = new HttpModelProviderBalanceMapper(async (url) => {
    const u = String(url);
    if (u.endsWith("/user/balance")) {
      return new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "42.50" }] }), { status: 200 });
    }
    if (u.endsWith("/api/v1/credits")) {
      return new Response(JSON.stringify({ data: { total_credits: 50, total_usage: 12.25 } }), { status: 200 });
    }
    if (u.endsWith("/v1/users/me/balance")) {
      return new Response(JSON.stringify({ data: { available_balance: 88.1 } }), { status: 200 });
    }
    if (u.endsWith("/v1/user/info")) {
      return new Response(JSON.stringify({ data: { totalBalance: "19.8" } }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });

  const ds = await mapper.query({ baseUrl: "https://api.deepseek.com/v1", balanceProvider: "DEEPSEEK", apiKey: "sk-ds" });
  assert.equal(ds.ok, true);
  assert.equal(ds.currency, "CNY");
  assert.equal(ds.remaining, 42.5);

  const or = await mapper.query({ baseUrl: "https://openrouter.ai/api/v1", balanceProvider: "OPENROUTER", apiKey: "sk-or" });
  assert.equal(or.ok, true);
  assert.equal(or.currency, "USD");
  assert.equal(or.remaining, 37.75);
  assert.equal(or.used, 12.25);

  const kimi = await mapper.query({ baseUrl: "https://api.moonshot.cn/v1", balanceProvider: "MOONSHOT", apiKey: "sk-ms" });
  assert.equal(kimi.ok, true);
  assert.equal(kimi.remaining, 88.1);

  const sf = await mapper.query({ baseUrl: "https://api.siliconflow.cn/v1", balanceProvider: "SILICONFLOW", apiKey: "sk-sf" });
  assert.equal(sf.ok, true);
  assert.equal(sf.remaining, 19.8);
});

test("Model provider CRUD encrypts balanceToken, masks hints, preserves/clears on update and enforces ADMIN on balance endpoint", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const providerService = new ModelProviderService(new D1ModelProviderMapper(db.binding));
    const env = {
      ADMIN_MODEL_GATEWAY_ENABLED: "true",
      MODEL_PROVIDER_ENCRYPTION_KEY: TEST_KEY,
      resolveUser: async (req) => {
        const role = req.headers.get("x-role");
        if (!role) return new Response(JSON.stringify({ code: 401, message: "未登录", data: null }), { status: 401 });
        return { id: 1, role };
      },
    };
    const call = (path, method = "GET", body, role = "ADMIN") => handleAdminSettingsRequest(
      new Request(`https://core.test${path}`, {
        method,
        headers: { ...(role ? { "x-role": role } : {}), ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      env,
      providerService,
      {},
      {},
      {},
    );

    const createdRes = await call("/api/admin/model-providers", "POST", {
      name: "Okinto",
      vendor: "OPENAI_COMPATIBLE",
      baseUrl: "https://api.okinto.com/v1",
      apiKey: "sk-secret-api-key-9999",
      balanceProvider: "NEW_API",
      balanceToken: "nap_secret_panel_token_ABCD",
      balanceUserId: "3562",
      enabled: true,
      priority: 1,
    });
    assert.equal(createdRes.status, 200);
    const created = (await createdRes.json()).data;
    assert.equal(created.balanceProvider, "NEW_API");
    assert.equal(created.balanceTokenConfigured, true);
    assert.equal(created.balanceUserId, "3562");
    assert.equal(JSON.stringify(created).includes("nap_secret_panel_token_ABCD"), false);

    // Updating without balanceToken preserves existing encrypted token.
    const keptRes = await call(`/api/admin/model-providers/${created.id}`, "PUT", {
      name: "Okinto",
      vendor: "OPENAI_COMPATIBLE",
      baseUrl: "https://api.okinto.com/v1",
      apiKey: null,
      balanceProvider: "NEW_API",
      balanceUserId: "3562",
      enabled: true,
      priority: 1,
    });
    assert.equal(keptRes.status, 200);
    assert.equal((await keptRes.json()).data.balanceTokenConfigured, true);

    // Non-admin is forbidden from balance endpoint.
    const forbidden = await call(`/api/admin/model-providers/${created.id}/balance`, "GET", undefined, "USER");
    assert.equal(forbidden.status, 403);

    // Verify service decrypts stored balance token for remote query.
    let capturedToken = "";
    const balSvc = new ModelProviderBalanceService(providerService, {
      async query(input) {
        capturedToken = input.balanceToken ?? "";
        return { ok: true, supported: true, balanceProvider: input.balanceProvider, currency: "USD", remaining: 114.62, latencyMs: 5, checkedAt: new Date().toISOString() };
      },
    });
    const queried = await balSvc.queryForProvider(created.id, TEST_KEY);
    assert.equal(queried.ok, true);
    assert.equal(capturedToken, "nap_secret_panel_token_ABCD");

    // Clearing balanceToken removes stored secret.
    const clearedRes = await call(`/api/admin/model-providers/${created.id}`, "PUT", {
      name: "Okinto",
      vendor: "OPENAI_COMPATIBLE",
      baseUrl: "https://api.okinto.com/v1",
      apiKey: null,
      balanceProvider: null,
      clearBalanceToken: true,
      balanceUserId: null,
      enabled: true,
      priority: 1,
    });
    assert.equal(clearedRes.status, 200);
    const cleared = (await clearedRes.json()).data;
    assert.equal(cleared.balanceProvider, null);
    assert.equal(cleared.balanceTokenConfigured, false);
  } finally {
    db.close();
  }
});
