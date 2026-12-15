import assert from "node:assert/strict";
import test from "node:test";
import { WechatCredentialService } from "../.test-build/services/wechat-credential-service.js";
import { WechatLoginQrMapper } from "../.test-build/mappers/wechat-login-qr-mapper.js";
import { encryptSecret } from "../.test-build/services/secret-service.js";

test("admin environment edits preserve a write-only secret and reject changing AppID without replacement", async () => {
  const key = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
  const encryptedAppSecret = await encryptSecret("test-secret", key);
  let row = { appId: "wx-test", encryptedAppSecret, updatedAt: "now", envVersion: "trial" };
  const repository = {
    async findWechatCredential() { return row; },
    async saveWechatCredential(appId, encrypted, envVersion) {
      row = { appId, encryptedAppSecret: encrypted, envVersion, updatedAt: "later" }; return row;
    },
  };
  const service = new WechatCredentialService(repository, "release");
  assert.equal((await service.adminView()).envVersion, "trial");
  const result = await service.saveAdminCredential("wx-test", "", key, "develop");
  assert.equal(result.kind, "saved");
  assert.equal(row.encryptedAppSecret, encryptedAppSecret);
  assert.equal((await service.resolve(undefined, undefined, key)).envVersion, "develop");
  assert.equal(JSON.stringify(result).includes("test-secret"), false);
  assert.equal((await service.saveAdminCredential("wx-other", "", key, "release")).kind, "secret_required");
  delete row.envVersion;
  assert.equal((await service.adminView()).envVersion, "release");
  assert.equal((await new WechatCredentialService(repository).adminView()).envVersion, "trial");
});

test("QR uses the managed environment and logs only safe WeChat error metadata", async () => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const logs = [];
  try {
    console.warn = value => logs.push(JSON.parse(value));
    for (const envVersion of ["trial", "develop", "release"]) {
      const mapper = new WechatLoginQrMapper({}, {
        async resolve() { return { kind: "configured", appId: "id", appSecret: "secret", envVersion }; },
      }, "trace-test");
      mapper.getAccessToken = async () => "test-token";
      globalThis.fetch = async (_url, init) => {
        assert.equal(JSON.parse(init.body).env_version, envVersion);
        return Response.json({ errcode: 85079, errmsg: "secret token ip private detail" });
      };
      assert.equal(await mapper.createPaymentQr("test-ticket"), null);
      assert.deepEqual(logs.at(-1), { event: "wechat_qr_failed", stage: "qr_response", reason: "wechat_rejected", traceId: "trace-test",
        envVersion, page: "pages/scan-payment/index", status: 200, wechatCode: 85079 });
    }
    assert.equal(JSON.stringify(logs).includes("private detail"), false);
    const invalid = new WechatLoginQrMapper({}, { async resolve() { return { kind: "invalid" }; } });
    assert.equal(await invalid.createPaymentQr("ticket"), null);
    assert.equal(logs.at(-1).stage, "credential");
  } finally { globalThis.fetch = originalFetch; console.warn = originalWarn; }
});


test("migration defaults existing credentials to trial and the real mapper persists environment without losing ciphertext", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { readFileSync } = await import("node:fs");
  const { D1IdentityMapper } = await import("../.test-build/mappers/d1-identity-mapper.js");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE wechat_credential (id INTEGER PRIMARY KEY, app_id TEXT, encrypted_app_secret TEXT, updated_at TEXT DEFAULT 'now')");
    db.prepare("INSERT INTO wechat_credential (id, app_id, encrypted_app_secret) VALUES (1, ?, ?)").run("wx-id", "ciphertext");
    db.exec(readFileSync(new URL("../migrations/0014_wechat_environment.sql", import.meta.url), "utf8"));
    const binding = { prepare(sql) {
      let values = [];
      const query = { bind(...args) { values = args; return query; }, async first() { return db.prepare(sql).get(...values) ?? null; } };
      return query;
    } };
    const mapper = new D1IdentityMapper(binding);
    assert.equal((await mapper.findWechatCredential()).envVersion, "trial");
    await mapper.saveWechatCredential("wx-id", "ciphertext", "release");
    const stored = await mapper.findWechatCredential();
    assert.equal(stored.envVersion, "release");
    assert.equal(stored.encryptedAppSecret, "ciphertext");
    assert.throws(() => db.exec("UPDATE wechat_credential SET env_version = 'bad'"));
  } finally { db.close(); }
});


test("QR failures identify credentials, Redis, WeChat rejections, transport and response failures without leaking payloads", async () => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const logs = [];
  const credentials = { async resolve() { return { kind: "configured", appId: "secret-app-id", appSecret: "private-secret", envVersion: "trial" }; } };
  const env = { UPSTASH_REDIS_REST_URL: "https://redis.test", UPSTASH_REDIS_REST_TOKEN: "private-redis-token" };
  const png = new Uint8Array(128); png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const cases = [
    { stage: "credential", reason: "database_schema_missing", credentialError: new Error("no such column: env_version private-secret") },
    { stage: "access_token_cache_read", reason: "redis_not_configured", noRedis: true },
    { stage: "access_token_cache_read", reason: "authentication_failed", redisError: true },
    { stage: "access_token_request", reason: "timeout", tokenError: new DOMException("private-secret", "TimeoutError") },
    { stage: "access_token_request", reason: "request_failed", tokenError: new TypeError("private-secret", { cause: Object.assign(new Error("private"), { code: "ECONNRESET" }) }), transportCode: "ECONNRESET" },
    { stage: "access_token_response", reason: "wechat_rejected", tokenResponse: () => Response.json({ errcode: 40164, errmsg: "private-secret 127.0.0.1" }), wechatCode: 40164 },
    { stage: "access_token_response", reason: "invalid_json", tokenResponse: () => new Response("private-secret") },
    { stage: "access_token_response", reason: "invalid_token_response", tokenResponse: () => Response.json({ access_token: "private-access-token", expires_in: 0 }) },
    { stage: "access_token_response", reason: "response_too_large", tokenResponse: () => new Response("private-secret", { headers: { "content-length": "20000" } }) },
    { stage: "access_token_cache_write", reason: "authentication_failed", writeError: true },
    { stage: "qr_request", reason: "aborted", qrError: new DOMException("private-secret", "AbortError") },
    { stage: "qr_response", reason: "wechat_rejected", qrResponse: () => new Response(JSON.stringify({ errcode: 85079, errmsg: "private-secret" }), { headers: { "content-type": "text/plain" } }), wechatCode: 85079 },
    { stage: "qr_response", reason: "http_or_response_error", qrResponse: () => new Response("private-secret", { status: 502 }), parseFailure: "invalid_json" },
    { stage: "qr_response", reason: "invalid_image_signature", qrResponse: () => new Response("private-secret") },
    { stage: "qr_response", reason: "empty_response", qrResponse: () => new Response(null) },
  ];
  try {
    console.warn = value => logs.push(JSON.parse(value));
    for (const scenario of cases) {
      logs.length = 0;
      const provider = scenario.credentialError ? { async resolve() { throw scenario.credentialError; } } : credentials;
      const mapper = new WechatLoginQrMapper(scenario.noRedis ? {} : env, provider, "trace-failure-test");
      globalThis.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.startsWith("https://redis.test")) {
          const raw = JSON.parse(init?.body ?? await input.text());
          const pipeline = url.endsWith("/pipeline");
          const commands = pipeline ? raw : [raw];
          const results = commands.map(command => {
            if (scenario.redisError || (scenario.writeError && String(command[0]).toUpperCase() === "SET")) return { error: "WRONGPASS private-secret" };
            return { result: String(command[0]).toUpperCase() === "GET" ? null : "OK" };
          });
          return Response.json(pipeline ? results : results[0]);
        }
        if (url.startsWith("https://api.weixin.qq.com/cgi-bin/token")) {
          if (scenario.tokenError) throw scenario.tokenError;
          return scenario.tokenResponse?.() ?? Response.json({ access_token: "private-access-token", expires_in: 7200 });
        }
        if (scenario.qrError) throw scenario.qrError;
        return scenario.qrResponse?.() ?? new Response(png, { headers: { "content-type": "image/png" } });
      };
      assert.equal(await mapper.createPaymentQr("private-ticket"), null, scenario.stage + scenario.reason);
      assert.equal(logs.length, 1, "one diagnostic per handled failure");
      assert.equal(logs[0].traceId, "trace-failure-test");
      for (const key of ["stage", "reason", "transportCode", "wechatCode", "parseFailure"]) {
        assert.equal(logs[0][key], scenario[key], key + " " + scenario.stage);
      }
      const output = JSON.stringify(logs);
      for (const secret of ["private-secret", "private-ticket", "private-access-token", "private-redis-token", "secret-app-id", "127.0.0.1"]) assert.equal(output.includes(secret), false);
    }
  } finally { globalThis.fetch = originalFetch; console.warn = originalWarn; }
});

test("credential diagnostics distinguish missing key, malformed key, wrong key and absent managed credentials", async () => {
  const key = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
  const wrongKey = btoa(String.fromCharCode(...new Uint8Array(32).fill(8)));
  const encryptedAppSecret = await encryptSecret("secret", key);
  const service = new WechatCredentialService({ async findWechatCredential() { return { appId: "id", encryptedAppSecret }; } });
  assert.deepEqual(await service.resolve(undefined, undefined, undefined), { kind: "invalid", reason: "encryption_key_missing" });
  assert.deepEqual(await service.resolve(undefined, undefined, "bad-key"), { kind: "invalid", reason: "encryption_key_invalid" });
  assert.deepEqual(await service.resolve(undefined, undefined, wrongKey), { kind: "invalid", reason: "decrypt_failed" });
  const empty = new WechatCredentialService({ async findWechatCredential() { return null; } });
  assert.deepEqual(await empty.resolve(undefined, undefined, undefined), { kind: "unconfigured", reason: "credentials_missing" });
});


test("invalid cached WeChat token forces one refresh and retries QR creation only once", async () => {
  const oldFetch = globalThis.fetch, oldWarn = console.warn;
  const logs = [];
  try {
    console.warn = value => logs.push(JSON.parse(value));
    const mapper = new WechatLoginQrMapper({}, { async resolve() { return { kind: "configured", appId: "id", appSecret: "secret", envVersion: "trial" }; } }, "trace-retry");
    const refreshes = [];
    mapper.getAccessToken = async (_id, _secret, _context, refresh) => { refreshes.push(refresh); return refresh ? "fresh" : "stale"; };
    const png = new Uint8Array(128); png.set([0x89, 0x50, 0x4e, 0x47]);
    globalThis.fetch = async url => new URL(url).searchParams.get("access_token") === "stale"
      ? Response.json({errcode: 40001}) : new Response(png, {headers:{"content-type":"image/png"}});
    assert.match(await mapper.createPaymentQr("ticket"), /^data:image\/png;base64,/);
    assert.deepEqual(refreshes, [false,true]);
    assert.equal(logs[0].event, "wechat_qr_token_refresh");
    refreshes.length=0; logs.length=0;
    globalThis.fetch = async () => Response.json({errcode:40001});
    assert.equal(await mapper.createPaymentQr("ticket"), null);
    assert.deepEqual(refreshes, [false,true]);
    assert.equal(logs.at(-1).event, "wechat_qr_failed");
    assert.equal(logs.at(-1).wechatCode, 40001);
  } finally { globalThis.fetch=oldFetch; console.warn=oldWarn; }
});

test("createTrialEntryQr forces trial env_version even when credential defaults to release", async () => {
  const { handleInternalWechatMiniappRequest } = await import(
    "../.test-build/controllers/internal-wechat-miniapp-controller.js"
  );
  const oldFetch = globalThis.fetch;
  try {
    const mapper = new WechatLoginQrMapper(
      {},
      { async resolve() { return { kind: "configured", appId: "wx-id", appSecret: "sec", envVersion: "release" }; } },
      "trace-trial-qr",
    );
    mapper.getAccessToken = async () => "token-123";
    const png = new Uint8Array(128);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let capturedBody = null;
    globalThis.fetch = async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return new Response(png, { headers: { "content-type": "image/png" } });
    };
    const resp = await handleInternalWechatMiniappRequest(
      new Request("https://core.internal/internal/v1/wechat/miniapp/trial-qrcode", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ page: "pages/main/index" }),
      }),
      mapper,
    );
    assert.equal(resp.status, 200);
    const json = await resp.json();
    assert.match(json.data.qrcodeDataUrl, /^data:image\/png;base64,/);
    assert.deepEqual(capturedBody, {
      scene: "entry=trial",
      page: "pages/main/index",
      check_path: false,
      env_version: "trial",
      width: 320,
    });
  } finally {
    globalThis.fetch = oldFetch;
  }
});
