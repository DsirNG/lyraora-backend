import assert from "node:assert/strict";
import test from "node:test";
import { handleRuntimeSettings, resolveRuntimeSettings, SETTINGS_FIELDS, CONTROL_PLANE_SETTINGS_FIELDS, SETTINGS_SECTIONS, settingsSection } from "@dinqor/worker-runtime/settings";
import { testD1 } from "../../../scripts/test-d1.mjs";
import coreWorker from "../.test-build/index.js";
import { signJwtToken } from "../.test-build/auth.js";
const key = Buffer.alloc(32, 91).toString("base64");
test("bound Agent loads its saved chat model despite a stale deployment switch", async () => {
  const db = testD1(new URL("../../agent/migrations/", import.meta.url));
  try {
    const env = { DB: db.binding, CORE_SERVICE: { fetch() {} }, RUNTIME_SETTINGS_ENABLED: "false", RUNTIME_SETTINGS_ENCRYPTION_KEY: key };
    const response = await handleRuntimeSettings(request("agent", { revision: 0, values: { AGENT_MODEL_NAME: "managed-chat" }, reset: [] }, "ADMIN", "models"), env, "agent");
    assert.equal(response.status, 200);
    const resolved = await resolveRuntimeSettings(env, "agent");
    assert.equal(resolved.AGENT_MODEL_NAME, "managed-chat");
    assert.equal(resolved.CORE_SERVICE_URL, "https://core.internal");
  } finally { db.close(); }
});
const request = (owner, input, role = "ADMIN", section = owner === "payment" ? "payment" : "storage") => new Request(owner === "sms"
  ? "https://test/api/admin/runtime-settings/sms"
  : `https://test/api/admin/settings/${owner}/${section}`, {
  headers: { "x-user-id": "1", "x-user-role": role, "content-type": "application/json" },
  ...(input ? { method: "PUT", body: JSON.stringify(input) } : {}),
});

test("shared storage connections inherit, override as a pair, and reset without inheriting takeover or admin access", async () => {
  assert.ok(CONTROL_PLANE_SETTINGS_FIELDS.shared.some(f => f.key === "STORAGE_SERVICE_TOKEN"));
  assert.equal(CONTROL_PLANE_SETTINGS_FIELDS.shared.some(f => ["STORAGE_ADMIN_TOKEN", "STORAGE_SERVICE_ENABLED"].includes(f.key)), false);
  for (const owner of ["core", "agent", "content-automation", "platform-integration", "bloghtml-preview"]) {
    const db = testD1(new URL(`../../${owner}/migrations/`, import.meta.url));
    try {
      const env = { DB: db.binding, RUNTIME_SETTINGS_ENABLED: "true", RUNTIME_SETTINGS_ENCRYPTION_KEY: key };
      const call = input => handleRuntimeSettings(new Request(`https://test/api/admin/runtime-settings/${owner}`, {
        headers: { "x-user-id": "1", "x-user-role": "ADMIN" },
        ...(input ? { method: "PUT", body: JSON.stringify(input) } : {}),
      }), env, owner);
      const push = new Request("https://test/internal/admin/shared-runtime-settings", { method: "PUT", body: JSON.stringify({ revision: 1, values: {
        STORAGE_SERVICE_URL: "https://shared-storage.example", STORAGE_SERVICE_TOKEN: "shared-business-secret",
      } }) });
      assert.equal((await handleRuntimeSettings(push.clone(), env, owner)).status, 200);
      assert.equal((await handleRuntimeSettings(push, env, owner)).status, 200);
      const conflicting = new Request(push.url, { method: "PUT", body: JSON.stringify({ revision: 1, values: {} }) });
      assert.equal((await handleRuntimeSettings(conflicting, env, owner)).status, 409);
      const stale = new Request(push.url, { method: "PUT", body: JSON.stringify({ revision: 0, values: {} }) });
      assert.equal((await handleRuntimeSettings(stale, env, owner)).status, 409);
      const cold = await resolveRuntimeSettings({ ...env, DB: { ...db.binding } }, owner);
      assert.equal(cold.STORAGE_SERVICE_URL, "https://shared-storage.example");
      let resolved = await resolveRuntimeSettings(env, owner);
      assert.equal(resolved.STORAGE_SERVICE_TOKEN, "shared-business-secret");
      assert.equal(resolved.STORAGE_SERVICE_ENABLED, "false");
      let view = await (await call()).json();
      assert.equal(view.data.storageConnection.mode, "shared");
      assert.equal(view.data.storageConnection.sharedConfigured, true);
      assert.equal(JSON.stringify(view).includes("shared-business-secret"), false);
      assert.equal((await call({ revision: 0, values: { STORAGE_SERVICE_URL: "https://local-storage.example" }, reset: [] })).status, 200);
      resolved = await resolveRuntimeSettings(env, owner);
      assert.equal(resolved.STORAGE_SERVICE_URL, "https://local-storage.example");
      assert.equal(resolved.STORAGE_SERVICE_TOKEN, "");
      view = await (await call()).json();
      assert.equal(view.data.storageConnection.mode, "local");
      assert.equal(view.data.fields.find(f => f.key === "STORAGE_SERVICE_TOKEN").source, "unconfigured");
      assert.equal((await call({ revision: 1, values: { STORAGE_SERVICE_TOKEN: "local-business-secret" }, reset: [] })).status, 200);
      assert.equal((await resolveRuntimeSettings(env, owner)).STORAGE_SERVICE_TOKEN, "local-business-secret");
      assert.equal((await call({ revision: 2, values: {}, reset: ["STORAGE_SERVICE_URL", "STORAGE_SERVICE_TOKEN"] })).status, 200);
      assert.equal((await resolveRuntimeSettings(env, owner)).STORAGE_SERVICE_TOKEN, "shared-business-secret");
    } finally { db.close(); }
  }
});
test("runtime configuration is encrypted, audited, revision guarded and isolated to its owning service", async () => {
  for (const owner of Object.keys(SETTINGS_FIELDS)) {
    const db = testD1(new URL(`../../${owner}/migrations/`, import.meta.url));
    try {
      const env = { DB: db.binding, RUNTIME_SETTINGS_ENABLED: "true", RUNTIME_SETTINGS_ENCRYPTION_KEY: key, ALIYUN_OSS_ACCESS_KEY_SECRET: "environment-secret" };
      const name = owner === "payment" ? "ALIPAY_PRIVATE_KEY" : owner === "sms" ? "HERO_SMS_API_KEY" : "ALIYUN_OSS_ACCESS_KEY_SECRET";
      let view = await (await handleRuntimeSettings(request(owner), env, owner)).json();
      assert.equal(view.data.revision, 0);
      assert.equal(JSON.stringify(view).includes("environment-secret"), false);
      if (name === "ALIYUN_OSS_ACCESS_KEY_SECRET") {
        const secretField = view.data.fields.find((f) => f.key === name);
        assert.equal(secretField.value, "");
        assert.equal(secretField.configured, false);
        assert.equal(secretField.source, "unconfigured");
      }
      const input = { revision: 0, values: { [name]: "write-only-secret" }, reset: [] };
      const saved = await handleRuntimeSettings(request(owner, input), env, owner);
      assert.equal(saved.status, 200);
      assert.equal(saved.headers.get("cache-control"), "no-store");
      const savedBody = await saved.json();
      assert.equal(JSON.stringify(savedBody).includes("write-only-secret"), false);
      assert.equal(savedBody.data.fields.find((f) => f.key === name).maskedValue, "writ••••cret");
      assert.equal((await resolveRuntimeSettings(env, owner))[name], "write-only-secret");
      assert.equal(env[name], name === "ALIYUN_OSS_ACCESS_KEY_SECRET" ? "environment-secret" : undefined);
      const row = db.sqlite.prepare("SELECT * FROM admin_runtime_settings").get();
      assert.equal(row.encrypted_values.includes("write-only-secret"), false);
      assert.equal(db.sqlite.prepare("SELECT COUNT(*) n FROM admin_runtime_settings_audit").get().n, 1);
      assert.equal((await handleRuntimeSettings(request(owner, input), env, owner)).status, 409);
      assert.equal((await handleRuntimeSettings(request(owner, { revision: 1, values: { JWT_SECRET: "forbidden" }, reset: [] }), env, owner)).status, 400);
      assert.equal((await handleRuntimeSettings(request(owner, { revision: 1, values: { [name]: "" }, reset: [] }), env, owner)).status, 200);
      assert.equal((await resolveRuntimeSettings(env, owner))[name], "");
      assert.equal((await handleRuntimeSettings(request(owner, { revision: 2, values: {}, reset: [name] }), env, owner)).status, 200);
      assert.equal((await resolveRuntimeSettings(env, owner))[name], "");
      assert.equal((await handleRuntimeSettings(request(owner, undefined, "USER"), env, owner)).status, 403);
      const wrong = { ...env, RUNTIME_SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 12).toString("base64") };
      await assert.rejects(resolveRuntimeSettings(wrong, owner));
    } finally { db.close(); }
  }
});
test("configuration bounds, JSON formatting, concurrent first saves and missing encryption fail safely", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const env = { DB: db.binding, RUNTIME_SETTINGS_ENABLED: "true", RUNTIME_SETTINGS_ENCRYPTION_KEY: key };
    for (const values of [{ BILLING_GRANT_REGISTER: "-1" }, { BILLING_ENABLED: "maybe" }, { BILLING_MODEL_PRICES_JSON: "invalid" }]) {
      assert.equal((await handleRuntimeSettings(request("core", { revision: 0, values, reset: [] }, "ADMIN", "billing"), env, "core")).status, 400);
    }
    const input = { revision: 0, values: { BILLING_MODEL_PRICES_JSON: '{\n "model": {}\n}', BILLING_GRANT_REGISTER: "2000" }, reset: [] };
    const responses = await Promise.all([1, 2].map(() => handleRuntimeSettings(request("core", input, "ADMIN", "billing"), env, "core")));
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
    assert.equal((await resolveRuntimeSettings(env, "core")).BILLING_GRANT_REGISTER, "2000");
    const failed = await handleRuntimeSettings(request("core", { revision: 1, values: { BILLING_ENABLED: "false" }, reset: [] }, "ADMIN", "billing"), { ...env, RUNTIME_SETTINGS_ENCRYPTION_KEY: "" }, "core");
    assert.equal(failed.status, 503);
    assert.equal(db.sqlite.prepare("SELECT revision FROM admin_runtime_settings").get().revision, 1);
  } finally { db.close(); }
});
test("Core ignores projected admin headers, validates live bearer identity and applies billing changes", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    db.sqlite.exec("INSERT INTO sys_user(id,username,role,phone_hash) VALUES(1,'admin','ADMIN',NULL),(2,'user','USER','ph_user_2')");
    const env = { DB: db.binding, INTERNAL_SERVICE_TOKEN: "service", JWT_SECRET: "runtime-settings-test-secret-with-32-bytes", RUNTIME_SETTINGS_ENABLED: "true", RUNTIME_SETTINGS_ENCRYPTION_KEY: key };
    const call = (path, token, input) => coreWorker.fetch(new Request(`https://core.test/api/admin/${path}`, {
      headers: { "x-dinqor-service-token": "service", "x-user-id": "1", "x-user-role": "ADMIN", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(input ? { method: "PUT", body: JSON.stringify(input) } : {}),
    }), env, { waitUntil() {} });
    assert.equal((await call("runtime-settings/core")).status, 401);
    const user = await signJwtToken("2", env.JWT_SECRET, { role: "USER", ver: 0, type: "access" }, 600);
    assert.equal((await call("runtime-settings/core", user)).status, 403);
    const admin = await signJwtToken("1", env.JWT_SECRET, { role: "ADMIN", ver: 0, type: "access" }, 600);
    assert.equal((await call("settings/core/billing", admin, { revision: 0, values: { BILLING_GRANT_REGISTER: "7500" }, reset: [] })).status, 200);
    const settings = await (await call("billing/settings", admin)).json();
    assert.equal(settings.data.grantRegister, 7500);
    const ingest = await coreWorker.fetch(new Request("https://core.test/internal/admin/gateway-traffic/ingest", {
      method: "POST",
      headers: { "x-dinqor-service-token": "service", "content-type": "application/json" },
      body: JSON.stringify({
        buckets: [{ minuteUtc: `${new Date().toISOString().slice(0, 16)}:00Z`, service: "agent", requests: 5, status2xx: 4, status4xx: 0, status5xx: 1, totalLatencyMs: 125, maxLatencyMs: 60 }],
        errors: [{ occurredAt: new Date().toISOString(), traceId: "tr-1", service: "agent", method: "POST", routePattern: "/api/agent/conversations", status: 503, latencyMs: 60, reason: "upstream_503" }],
      }),
    }), env, { waitUntil() {} });
    assert.equal(ingest.status, 200);
    const report = await (await coreWorker.fetch(new Request("https://core.test/internal/admin/gateway-traffic/report?hours=24", {
      headers: { "x-dinqor-service-token": "service" },
    }), env, { waitUntil() {} })).json();
    assert.equal(report.data.summary.totalRequests, 5);
    assert.equal(report.data.summary.status5xx, 1);
    assert.equal(report.data.recentErrors[0].traceId, "tr-1");
  } finally { db.close(); }
});


test("runtime and domain APIs enforce separate fields without dropping encrypted legacy settings", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const env = { DB: db.binding, RUNTIME_SETTINGS_ENABLED: "true", RUNTIME_SETTINGS_ENCRYPTION_KEY: key, BILLING_GRANT_REGISTER: "8000" };
    const runtimeRequest = input => new Request("https://test/api/admin/runtime-settings/core", {
      headers: { "x-user-id": "1", "x-user-role": "ADMIN" },
      ...(input ? { method: "PUT", body: JSON.stringify(input) } : {}),
    });
    const runtime = await (await handleRuntimeSettings(runtimeRequest(), env, "core")).json();
    assert.ok(runtime.data.fields.length > 0);
    assert.ok(runtime.data.fields.every(field => settingsSection(field.key) === "runtime"));
    assert.equal(runtime.data.fields.some(field => field.key === "BILLING_GRANT_REGISTER" || field.key.startsWith("ALIYUN_OSS_")), false);
    const forbidden = { revision: 0, values: { BILLING_GRANT_REGISTER: "1" }, reset: [] };
    assert.equal((await handleRuntimeSettings(runtimeRequest(forbidden), env, "core")).status, 400);
    assert.equal((await handleRuntimeSettings(request("core", forbidden, "USER", "billing"), env, "core")).status, 403);
    assert.equal((await handleRuntimeSettings(request("core", { revision: 0, values: { RECITATION_WORKER_BATCH_SIZE: "20" }, reset: [] }, "ADMIN", "billing"), env, "core")).status, 400);
    let billing = await (await handleRuntimeSettings(request("core", undefined, "ADMIN", "billing"), env, "core")).json();
    assert.equal(billing.data.fields.find(field => field.key === "BILLING_GRANT_REGISTER").value, "");
    assert.equal(billing.data.fields.find(field => field.key === "BILLING_PRE_CHECK_MIN_BALANCE").value, "");
    assert.ok(billing.data.fields.every(field => field.key.startsWith("BILLING_")));
    assert.equal((await handleRuntimeSettings(request("core", { revision: 0, values: { BILLING_GRANT_REGISTER: "7500" }, reset: [] }, "ADMIN", "billing"), env, "core")).status, 200);
    assert.equal((await handleRuntimeSettings(runtimeRequest({ revision: 1, values: { RECITATION_WORKER_BATCH_SIZE: "20" }, reset: [] }), env, "core")).status, 200);
    assert.equal((await resolveRuntimeSettings(env, "core")).BILLING_GRANT_REGISTER, "7500");
    assert.equal((await resolveRuntimeSettings(env, "core")).RECITATION_WORKER_BATCH_SIZE, "20");
    // Resets cannot cross domain boundaries; failed edits retain the last effective policy.
    assert.equal((await handleRuntimeSettings(runtimeRequest({ revision: 2, values: {}, reset: ["BILLING_GRANT_REGISTER"] }), env, "core")).status, 400);
    assert.equal((await handleRuntimeSettings(request("core", { revision: 1, values: { BILLING_GRANT_REGISTER: "0" }, reset: [] }, "ADMIN", "billing"), env, "core")).status, 409);
    assert.equal((await resolveRuntimeSettings(env, "core")).BILLING_GRANT_REGISTER, "7500");
  } finally { db.close(); }
});


test("every persisted field has an explicit editing domain and new fields never default to runtime", () => {
  for (const fields of Object.values({ ...SETTINGS_FIELDS, ...CONTROL_PLANE_SETTINGS_FIELDS })) {
    for (const field of fields) assert.ok(SETTINGS_SECTIONS.includes(settingsSection(field.key)), field.key);
  }
  assert.throws(() => settingsSection("NEW_BUSINESS_RULE"), /explicit editing owner/);
});


test("publishing config keeps the three cloud platforms together and away from MCP switches", () => {
  const publishingFields = SETTINGS_FIELDS["platform-integration"].filter(field => settingsSection(field.key) === "publishing");
  const keys = publishingFields.map(field => field.key);
  for (const key of [
    "PLATFORM_CSDN_API_KEY", "PLATFORM_CSDN_WEB_CONSOLE_SECRET",
    "PLATFORM_CSDN_ACCOUNT_API_KEY", "PLATFORM_CSDN_ACCOUNT_API_SECRET",
    "PLATFORM_CSDN_PUBLISHING_ENABLED", "PLATFORM_JUEJIN_PUBLISHING_ENABLED", "PLATFORM_WECHAT_MP_PUBLISHING_ENABLED",
    "JUEJIN_API_BASE_URL", "JUEJIN_DEFAULT_AID", "JUEJIN_CATALOG_FRESHNESS_HOURS",
    "WECHAT_MP_API_BASE_URL", "WECHAT_MP_PROXY_TOKEN", "WECHAT_MP_EGRESS_IP", "WECHAT_MP_PUBLIC_WEBHOOK_BASE_URL",
  ]) assert.ok(keys.includes(key), `${key} must be edited in the publishing section`);
  for (const key of ["PLATFORM_CSDN_PUBLISHING_ENABLED", "PLATFORM_JUEJIN_PUBLISHING_ENABLED", "PLATFORM_WECHAT_MP_PUBLISHING_ENABLED"]) {
    assert.equal(publishingFields.find(field => field.key === key).defaultValue, "true", `${key} must default to on`);
  }
  assert.equal(settingsSection("MCP_CSDN_ENABLED"), "platform");
  assert.equal(settingsSection("MCP_WECHAT_MP_ENABLED"), "platform");
  assert.equal(publishingFields.some(field => field.key.startsWith("MCP_")), false);
});


test("all service business settings ignore deployment values, including when management is disabled", async () => {
  for (const [owner, fields] of Object.entries(SETTINGS_FIELDS)) {
    const db = testD1(new URL(`../../${owner}/migrations/`, import.meta.url));
    try {
      const env = { DB: db.binding, JWT_SECRET: "retained-trust-root", RUNTIME_SETTINGS_ENABLED: "true", RUNTIME_SETTINGS_ENCRYPTION_KEY: key,
        ...Object.fromEntries(fields.map(field => [field.key, field.type === "boolean" ? (field.defaultValue === "true" ? "false" : "true") : "deployment-value"])) };
      for (const enabled of ["true", "false"]) {
        const resolved = await resolveRuntimeSettings({ ...env, RUNTIME_SETTINGS_ENABLED: enabled }, owner);
        assert.equal(resolved.JWT_SECRET, "retained-trust-root");
        for (const field of fields) assert.equal(resolved[field.key], field.defaultValue ?? (field.type === "boolean" ? "false" : ""), `${owner}:${field.key}`);
      }
    } finally { db.close(); }
  }
});

test("empty legacy switches and clearing saved switches cannot re-enable deployment settings", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const env = { DB: db.binding, RUNTIME_SETTINGS_ENABLED: "true", RUNTIME_SETTINGS_ENCRYPTION_KEY: key, ALIYUN_PNVS_ENABLED: "true" };
    for (const [revision, values, reset, expected] of [[0,{ALIYUN_PNVS_ENABLED:"true"},[],"true"],[1,{ALIYUN_PNVS_ENABLED:""},[],"false"],[2,{},["ALIYUN_PNVS_ENABLED"],"false"]]) {
      assert.equal((await handleRuntimeSettings(request("core",{revision,values,reset},"ADMIN","platform"),env,"core")).status,200);
      assert.equal((await resolveRuntimeSettings(env,"core")).ALIYUN_PNVS_ENABLED,expected);
    }
  } finally { db.close(); }
});

test("registry allowed hosts are managed in Core runtime settings without environment fallback", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const env = { DB: db.binding, RUNTIME_SETTINGS_ENABLED: "true", RUNTIME_SETTINGS_ENCRYPTION_KEY: key, SERVICE_REGISTRY_ALLOWED_HOSTS: "ignored.example.com" };
    assert.equal(settingsSection("SERVICE_REGISTRY_ALLOWED_HOSTS"), "runtime");
    assert.equal((await resolveRuntimeSettings(env, "core")).SERVICE_REGISTRY_ALLOWED_HOSTS, "");
    const response = await handleRuntimeSettings(new Request("https://test/api/admin/runtime-settings/core", { method: "PUT", headers: { "x-user-id": "1", "x-user-role": "ADMIN" }, body: JSON.stringify({ revision: 0, values: { SERVICE_REGISTRY_ALLOWED_HOSTS: "health.example.com" }, reset: [] }) }), env, "core");
    assert.equal(response.status, 200);
    assert.equal((await resolveRuntimeSettings(env, "core")).SERVICE_REGISTRY_ALLOWED_HOSTS, "health.example.com");
  } finally { db.close(); }
});

test("unified all-section view and server-side bootstrap migrate env secrets without runtime fallback", async () => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  try {
    const env = {
      DB: db.binding,
      RUNTIME_SETTINGS_ENABLED: "true",
      RUNTIME_SETTINGS_ENCRYPTION_KEY: key,
      STORAGE_ADMIN_TOKEN: "secret-storage-admin-token-1234",
      RECITATION_WORKER_BATCH_SIZE: "invalid-not-integer",
    };
    assert.equal((await resolveRuntimeSettings(env, "core")).STORAGE_ADMIN_TOKEN, "");

    const bootRes = await handleRuntimeSettings(
      new Request("https://test/internal/admin/bootstrap-runtime-settings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operator: 1,
          defaults: {
            RECITATION_WORKER_BATCH_SIZE: "10",
            BILLING_ENABLED: "true",
          },
        }),
      }),
      env,
      "core",
    );
    assert.equal(bootRes.status, 200);
    const bootBody = await bootRes.json();
    assert.equal(JSON.stringify(bootBody).includes("secret-storage-admin-token-1234"), false);
    assert.ok(bootBody.data.appliedKeys.includes("STORAGE_ADMIN_TOKEN"));
    assert.ok(bootBody.data.appliedKeys.includes("RECITATION_WORKER_BATCH_SIZE"));

    const resolved = await resolveRuntimeSettings(env, "core");
    assert.equal(resolved.STORAGE_ADMIN_TOKEN, "secret-storage-admin-token-1234");
    assert.equal(resolved.RECITATION_WORKER_BATCH_SIZE, "10");
    assert.equal(resolved.BILLING_ENABLED, "true");

    const allViewRes = await handleRuntimeSettings(request("core", undefined, "ADMIN", "all"), env, "core");
    assert.equal(allViewRes.status, 200);
    const allView = (await allViewRes.json()).data;
    assert.equal(allView.fields.length, SETTINGS_FIELDS.core.length);
    assert.ok(allView.fields.every((field) => field.section === settingsSection(field.key)));
    const tokenField = allView.fields.find((field) => field.key === "STORAGE_ADMIN_TOKEN");
    assert.equal(tokenField.configured, true);
    assert.equal(tokenField.value, "");
  } finally {
    db.close();
  }
});
