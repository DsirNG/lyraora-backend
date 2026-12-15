import assert from "node:assert/strict";
import test from "node:test";
import { AgentWebSettingsService } from "../.test-build/services/agent-web-settings-service.js";
import { AgentWebResearchService } from "../.test-build/services/agent-web-research-service.js";
import { handleAgentWebSettingsRequest } from "../.test-build/controllers/agent-web-settings-controller.js";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { D1AgentWebSettingsMapper } from "../.test-build/mappers/d1-agent-web-settings-mapper.js";

function fixture(env = {}) {
  let row = null;
  let probes = 0;
  const repository = { async find() { return row; }, async save(input) { row = { ...input, updatedAt: "2026-11-14T01:00:00Z" }; } };
  const service = new AgentWebSettingsService(repository, { AGENT_MCP_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), ...env }, key => ({
    async search(input) { probes++; assert.equal(key, "tvly-test-key"); assert.equal(input.limit, 1); return []; },
    async read() { throw new Error("unused"); },
  }));
  return { service, repository, get row() { return row; }, get probes() { return probes; } };
}

test("admin settings encrypt API keys, keep empty updates, replace/remove explicitly and never return secrets", async () => {
  const f = fixture();
  assert.equal((await f.service.view()).apiKeyConfigured, false);
  await assert.rejects(f.service.save({ enabled: true }, 42), { status: 400 });
  const saved = await f.service.save({ enabled: true, apiKey: "tvly-test-key" }, 42);
  assert.ok(f.row.encryptedApiKey.startsWith("v1."));
  assert.ok(!JSON.stringify(f.row).includes("tvly-test-key"));
  assert.ok(!JSON.stringify(saved).includes("tvly-test-key"));
  assert.equal(saved.apiKeyConfigured, true);
  assert.equal(saved.apiKeyHint, "tvly••••-key");
  assert.equal(saved.source, "admin");
  assert.equal((await f.service.runtime()).apiKey, "tvly-test-key");
  const original = f.row.encryptedApiKey;
  await f.service.save({ enabled: false, apiKey: "" }, 43);
  assert.equal(f.row.encryptedApiKey, original);
  assert.equal((await f.service.runtime()).apiKey, undefined);
  assert.equal((await f.service.runtime()).allowNativeSearch, false);
  await f.service.save({ enabled: true, apiKey: "tvly-replacement" }, 43);
  assert.notEqual(f.row.encryptedApiKey, original);
  assert.equal((await f.service.runtime()).apiKey, "tvly-replacement");
  await f.service.save({ enabled: false, clearApiKey: true }, 43);
  assert.equal(f.row.encryptedApiKey, null);
  assert.equal((await f.service.view()).apiKeyConfigured, false);
});

test("explicit admin disable/removal overrides environment credentials and corrupted keys fail closed", async () => {
  const f = fixture({ TAVILY_API_KEY: "tvly-test-key" });
  assert.equal((await f.service.runtime()).apiKey, "tvly-test-key");
  await f.service.save({ enabled: false }, 42);
  assert.equal((await f.service.runtime()).apiKey, undefined);
  await f.service.save({ enabled: false, clearApiKey: true }, 42);
  assert.equal((await f.service.runtime()).allowNativeSearch, false);
  await f.service.save({ enabled: true, apiKey: "tvly-test-key" }, 42);
  f.row.encryptedApiKey += "corruption";
  await assert.rejects(f.service.runtime(), { status: 503 });
  const research = new AgentWebResearchService(undefined, async () => {
    await f.service.runtime(); throw new Error("unreachable");
  });
  await research.initialize();
  assert.equal(research.available, false);
  assert.equal(research.nativeSearchAllowed, false);
  assert.deepEqual(await fixture({ AGENT_WEB_SEARCH_ENABLED: "false", TAVILY_API_KEY: "tvly-test-key" }).service.runtime(), { allowNativeSearch: false });
});

test("missing encryption configuration cannot write plaintext and probes use saved credentials only", async () => {
  const bad = fixture({ AGENT_MCP_CREDENTIAL_ENCRYPTION_KEY: "bad" });
  assert.equal((await bad.service.view()).encryptionReady, false);
  await assert.rejects(bad.service.save({ enabled: true, apiKey: "tvly-test-key" }, 42), { status: 503 });
  assert.equal(bad.row, null);
  const f = fixture();
  await assert.rejects(f.service.probe(new AbortController().signal), { status: 400 });
  await f.service.save({ enabled: true, apiKey: "tvly-test-key" }, 42);
  const result = await f.service.probe(new AbortController().signal);
  assert.equal(result.ok, true);
  assert.equal(f.probes, 1);
  assert.ok(!JSON.stringify(result).includes("tvly-test-key"));
});

test("search admin controller enforces auth before reading settings and bounds input", async () => {
  const f = fixture();
  const make = (method = "GET", body, path = "") => new Request(`https://agent.test/api/admin/agent-web-search${path}`, {
    method, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  for (const status of [401, 403]) {
    const response = await handleAgentWebSettingsRequest(make("PUT", { enabled: true, apiKey: "tvly-test-key" }), f.service,
      { async currentAdminUserId() { return Response.json({ code: status, data: null }, { status }); } });
    assert.equal(response.status, status);
    assert.equal(f.row, null);
  }
  const auth = { async currentAdminUserId() { return 42; } };
  const saved = await handleAgentWebSettingsRequest(make("PUT", { enabled: true, apiKey: "tvly-test-key" }), f.service, auth);
  assert.equal(saved.status, 200);
  assert.ok(!JSON.stringify(await saved.json()).includes("tvly-test-key"));
  assert.equal((await handleAgentWebSettingsRequest(make("PUT", "x".repeat(4100)), f.service, auth)).status, 413);
  assert.equal((await handleAgentWebSettingsRequest(make("PUT", "{"), f.service, auth)).status, 400);
  assert.equal((await handleAgentWebSettingsRequest(make("DELETE"), f.service, auth)).status, 405);
  assert.equal((await handleAgentWebSettingsRequest(make("POST", {}, "/test"), f.service, auth)).status, 200);
});

test("D1 migration and mapper persist an encrypted singleton without touching other services", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync(new URL("../migrations/0012_agent_web_settings.sql", import.meta.url), "utf8"));
    const binding = { prepare(sql) {
      const statement = db.prepare(sql);
      return { async first() { return statement.get() ?? null; }, bind(...args) { return { async run() { return statement.run(...args); } }; } };
    } };
    const mapper = new D1AgentWebSettingsMapper(binding);
    assert.equal(await mapper.find(), null);
    await mapper.save({ enabled: true, encryptedApiKey: "v1.ciphertext", updatedBy: 42 });
    await mapper.save({ enabled: false, encryptedApiKey: "v1.ciphertext", updatedBy: 43 });
    assert.equal((await mapper.find()).enabled, false);
    assert.equal(db.prepare("SELECT count(*) AS total FROM agent_web_settings").get().total, 1);
    assert.equal(db.prepare("SELECT updated_by FROM agent_web_settings").get().updated_by, 43);
  } finally { db.close(); }
});

import { AgentWebResearchError } from "../.test-build/interfaces/agent-web-research-port.js";

test("multi-key pool tracks per-key used/remaining credits, switches on threshold, and fails over on 429", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync(new URL("../migrations/0012_agent_web_settings.sql", import.meta.url), "utf8"));
    db.exec(readFileSync(new URL("../migrations/0017_agent_web_search_key_pool.sql", import.meta.url), "utf8"));
    const binding = {
      prepare(sql) {
        const statement = db.prepare(sql);
        return {
          async first() { return statement.get() ?? null; },
          async all() { return { results: statement.all() ?? [] }; },
          async run() { return { meta: { changes: statement.run().changes } }; },
          bind(...args) {
            return {
              async first() { return statement.get(...args) ?? null; },
              async all() { return { results: statement.all(...args) ?? [] }; },
              async run() { return { meta: { changes: statement.run(...args).changes } }; },
            };
          },
        };
      },
    };
    const mapper = new D1AgentWebSettingsMapper(binding);
    const usageByKey = {
      "tvly-primary-key": { currentPlan: "Researcher", planUsage: 850, planLimit: 1000, keyUsage: 855, keyLimit: null, searchUsage: 855, extractUsage: 0 },
      "tvly-backup-key": { currentPlan: "Researcher", planUsage: 120, planLimit: 1000, keyUsage: 120, keyLimit: null, searchUsage: 120, extractUsage: 0 },
    };
    let failFirstKey = false;
    const usedKeys = [];
    const service = new AgentWebSettingsService(
      mapper,
      { AGENT_MCP_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64") },
      (rawKey) => ({
        async search() {
          usedKeys.push(rawKey);
          if (failFirstKey && rawKey === "tvly-primary-key") {
            throw new AgentWebResearchError("WEB_RATE_LIMITED", "搜索服务请求过于频繁，请稍后重试", true);
          }
          return [{ title: "ok", url: "https://example.org/a", snippet: "ok" }];
        },
        async read() { throw new Error("unused"); },
        async usage() { return usageByKey[rawKey] ?? null; },
      }),
    );

    await service.createKey({ name: "主账号A", apiKey: "tvly-primary-key", sortOrder: 0 }, 1);
    await service.createKey({ name: "备用账号B", apiKey: "tvly-backup-key", sortOrder: 1 }, 1);
    await service.save({ enabled: true, switchThresholdPercent: 80 }, 1);

    const view = await service.view();
    assert.equal(view.keys.length, 2);
    // Primary key took max(850, 855) = 855 used / 145 remaining / 85.5% >= 80% threshold!
    assert.equal(view.keys[0].quota.used, 855);
    assert.equal(view.keys[0].quota.remaining, 145);
    assert.equal(view.keys[0].quota.limit, 1000);
    assert.equal(view.keys[0].routeStatus, "threshold_reached");
    // Backup key is 120 / 1000 (12%) < 80% -> promoted to active!
    assert.equal(view.keys[1].quota.used, 120);
    assert.equal(view.keys[1].quota.remaining, 880);
    assert.equal(view.keys[1].routeStatus, "active");
    assert.equal(view.poolSummary.used, 975);
    assert.equal(view.poolSummary.remaining, 1025);
    assert.equal(view.poolSummary.limit, 2000);
    assert.ok(!JSON.stringify(view).includes("tvly-primary-key"));
    assert.ok(!JSON.stringify(view).includes("tvly-backup-key"));

    // Runtime automatically routes to Backup key because Primary crossed 80% threshold.
    const runtime1 = await service.runtimeProvider();
    await runtime1.provider.search({ query: "ai", limit: 1 }, new AbortController().signal);
    assert.deepEqual(usedKeys, ["tvly-backup-key"]);

    // Raise threshold to 95%: Primary becomes active again, and fails over to Backup on 429!
    usedKeys.length = 0;
    failFirstKey = true;
    await service.save({ enabled: true, switchThresholdPercent: 95 }, 1);
    await service.view();
    const runtime2 = await service.runtimeProvider();
    const results = await runtime2.provider.search({ query: "ai", limit: 1 }, new AbortController().signal);
    assert.equal(results.length, 1);
    assert.deepEqual(usedKeys, ["tvly-primary-key", "tvly-backup-key"]);
  } finally {
    db.close();
  }
});

test("quota sync surfaces live, cached fallback with error reason, and unavailable diagnostics", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync(new URL("../migrations/0012_agent_web_settings.sql", import.meta.url), "utf8"));
    db.exec(readFileSync(new URL("../migrations/0017_agent_web_search_key_pool.sql", import.meta.url), "utf8"));
    const binding = {
      prepare(sql) {
        const statement = db.prepare(sql);
        return {
          async first() { return statement.get() ?? null; },
          async all() { return { results: statement.all() ?? [] }; },
          async run() { return { meta: { changes: statement.run().changes } }; },
          bind(...args) {
            return {
              async first() { return statement.get(...args) ?? null; },
              async all() { return { results: statement.all(...args) ?? [] }; },
              async run() { return { meta: { changes: statement.run(...args).changes } }; },
            };
          },
        };
      },
    };
    const mapper = new D1AgentWebSettingsMapper(binding);
    let failPrimary = false;
    const service = new AgentWebSettingsService(
      mapper,
      { AGENT_MCP_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString("base64") },
      (rawKey) => ({
        async search() { return []; },
        async read() { throw new Error("unused"); },
        async fetchUsage() {
          if (rawKey === "tvly-good-key") {
            if (failPrimary) {
              return { ok: false, usage: null, statusCode: 429, errorCode: "RATE_LIMITED", errorMessage: "Tavily 用量接口请求过于频繁，请稍后重试" };
            }
            return {
              ok: true,
              statusCode: 200,
              usage: { currentPlan: "Researcher", planUsage: 12, planLimit: 1000, keyUsage: 12, keyLimit: null, searchUsage: 12, extractUsage: 0 },
            };
          }
          return { ok: false, usage: null, statusCode: 401, errorCode: "UNAUTHORIZED", errorMessage: "API Key 无效或已失效，无法查询 Tavily 用量" };
        },
      }),
    );

    await service.createKey({ name: "Good-Key", apiKey: "tvly-good-key", sortOrder: 0 }, 1);
    await service.createKey({ name: "Bad-Key", apiKey: "tvly-bad-key", sortOrder: 1 }, 1);

    const first = await service.view();
    assert.equal(first.keys[0].quota.syncStatus, "live");
    assert.equal(first.keys[0].quota.used, 12);
    assert.equal(first.keys[0].quota.syncError, null);
    assert.equal(first.keys[1].quota.syncStatus, "unavailable");
    assert.equal(first.keys[1].quota.syncErrorCode, "UNAUTHORIZED");
    assert.match(first.keys[1].quota.syncError, /API Key 无效/);
    assert.equal(first.poolSummary.liveSyncedKeys, 1);
    assert.equal(first.poolSummary.staleKeys, 1);

    // When live sync fails later, previously synced key falls back to cached snapshot with explicit error reason.
    failPrimary = true;
    const second = await service.view();
    assert.equal(second.keys[0].quota.syncStatus, "cached");
    assert.equal(second.keys[0].quota.used, 12);
    assert.equal(second.keys[0].quota.syncErrorCode, "RATE_LIMITED");
    assert.match(second.keys[0].quota.syncError, /过于频繁/);
    assert.equal(second.poolSummary.liveSyncedKeys, 0);
    assert.equal(second.poolSummary.staleKeys, 2);
  } finally {
    db.close();
  }
});

test("console session authorization encrypts appSession, syncs exact /api/account usage, detects expiry, and clears cleanly", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync(new URL("../migrations/0012_agent_web_settings.sql", import.meta.url), "utf8"));
    db.exec(readFileSync(new URL("../migrations/0017_agent_web_search_key_pool.sql", import.meta.url), "utf8"));
    db.exec(readFileSync(new URL("../migrations/0019_agent_web_search_console_session.sql", import.meta.url), "utf8"));
    const binding = {
      prepare(sql) {
        const statement = db.prepare(sql);
        return {
          async first() { return statement.get() ?? null; },
          async all() { return { results: statement.all() ?? [] }; },
          async run() { return { meta: { changes: statement.run().changes } }; },
          bind(...args) {
            return {
              async first() { return statement.get(...args) ?? null; },
              async all() { return { results: statement.all(...args) ?? [] }; },
              async run() { return { meta: { changes: statement.run(...args).changes } }; },
            };
          },
        };
      },
    };
    const mapper = new D1AgentWebSettingsMapper(binding);
    let sessionExpired = false;
    const service = new AgentWebSettingsService(
      mapper,
      { AGENT_MCP_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64") },
      () => ({
        async search() { return []; },
        async read() { throw new Error("unused"); },
        async fetchUsage() {
          return {
            ok: true,
            statusCode: 200,
            usage: { currentPlan: "Researcher", planUsage: 6, planLimit: 1000, keyUsage: 6, keyLimit: null, searchUsage: 6, extractUsage: 0 },
          };
        },
        async fetchConsoleAccount(appSession) {
          assert.equal(appSession, "eyJ.real-console-token.sig");
          if (sessionExpired) {
            return { ok: false, account: null, statusCode: 401, errorCode: "SESSION_EXPIRED", errorMessage: "Tavily 控制台登录态已过期" };
          }
          return {
            ok: true,
            statusCode: 200,
            account: {
              email: "annie@example.com",
              name: "Annie",
              currentPlan: "Researcher",
              usage: 12,
              limit: 1000,
              addonLimit: 0,
              paygoUsage: 0,
              paygoLimit: null,
              lastReset: "2026-12-01T05:28:59.062000",
              resetCycle: "monthly",
            },
          };
        },
      }),
    );

    const created = await service.createKey({ name: "Primary", apiKey: "tvly-real-key", sortOrder: 0 }, 1);
    const keyId = created.keys[0].id;
    assert.equal(created.keys[0].quota.used, 6);
    assert.equal(created.keys[0].quota.syncSource, "api_usage");

    // Authorize via copied Windows cURL command through controller route.
    const curlPayload = `curl --url ^"https://app.tavily.com/api/account^" -b ^"foo=1; appSession=eyJ.real-console-token.sig^"`;
    const auth = { async currentAdminUserId() { return 1; } };
    const req = new Request(`https://agent.test/api/admin/agent-web-search/keys/${keyId}/console-session`, {
      method: "POST",
      body: JSON.stringify({ curl: curlPayload }),
    });
    const res = await handleAgentWebSettingsRequest(req, service, auth);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(!JSON.stringify(body).includes("eyJ.real-console-token.sig"));
    assert.equal(body.data.keys[0].quota.used, 12);
    assert.equal(body.data.keys[0].quota.remaining, 988);
    assert.equal(body.data.keys[0].quota.syncSource, "console_account");
    assert.equal(body.data.keys[0].quota.consoleAuthorized, true);
    assert.equal(body.data.keys[0].quota.consoleAccountEmail, "annie@example.com");

    // Verify encrypted at rest in D1.
    const rawRow = db.prepare("SELECT encrypted_console_session FROM agent_web_search_keys WHERE id = ?").get(keyId);
    assert.ok(rawRow.encrypted_console_session.startsWith("v1."));
    assert.ok(!rawRow.encrypted_console_session.includes("eyJ.real-console-token.sig"));

    // Expiry surfaces explicit flag while keeping cached 12/1000 snapshot.
    sessionExpired = true;
    const expiredView = await service.view();
    assert.equal(expiredView.keys[0].quota.consoleSessionExpired, true);
    assert.equal(expiredView.keys[0].quota.syncStatus, "cached");
    assert.equal(expiredView.keys[0].quota.used, 12);

    // Clear reverts to API usage.
    const cleared = await service.authorizeConsoleSession(keyId, { clear: true }, 1);
    assert.equal(cleared.keys[0].quota.consoleAuthorized, false);
    assert.equal(cleared.keys[0].quota.syncSource, "api_usage");
    assert.equal(cleared.keys[0].quota.used, 6);
  } finally {
    db.close();
  }
});

test("console session authorization rejects mismatched label email and duplicate account bindings", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync(new URL("../migrations/0012_agent_web_settings.sql", import.meta.url), "utf8"));
    db.exec(readFileSync(new URL("../migrations/0017_agent_web_search_key_pool.sql", import.meta.url), "utf8"));
    db.exec(readFileSync(new URL("../migrations/0019_agent_web_search_console_session.sql", import.meta.url), "utf8"));
    const binding = {
      prepare(query) {
        const statement = db.prepare(query);
        return {
          bind(...args) {
            return {
              async first() { return statement.get(...args) ?? null; },
              async all() { return { results: statement.all(...args) }; },
              async run() { return { meta: { changes: statement.run(...args).changes } }; },
            };
          },
          async first() { return statement.get() ?? null; },
          async all() { return { results: statement.all() }; },
          async run() { return { meta: { changes: statement.run().changes } }; },
        };
      },
    };
    const repo = new D1AgentWebSettingsMapper(binding);
    const service = new AgentWebSettingsService(
      repo,
      { AGENT_MCP_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64") },
      () => ({
        async search() { return []; },
        async read() { throw new Error("unused"); },
        async fetchConsoleAccount() {
          return {
            ok: true,
            statusCode: 200,
            account: {
              email: "annie@example.com",
              name: "Annie",
              currentPlan: "Researcher",
              usage: 38,
              limit: 1000,
              addonLimit: 0,
              lastReset: "2026-12-01T00:00:00Z",
            },
          };
        },
      }),
    );

    const added1 = await service.createKey({ name: "google-annie@example.com", apiKey: "tvly-dev-annie-1234567890" }, 1);
    const annieId = added1.keys[0].id;
    const added2 = await service.createKey({ name: "google-other@example.com", apiKey: "tvly-dev-other-1234567890" }, 1);
    const otherId = added2.keys.find(k => k.id !== annieId).id;
    const added3 = await service.createKey({ name: "Backup Key Without Email", apiKey: "tvly-dev-backup-1234567890" }, 1);
    const backupId = added3.keys.find(k => k.id !== annieId && k.id !== otherId).id;

    // 1. Matching email binds cleanly.
    const bound = await service.authorizeConsoleSession(annieId, { appSession: "tok-annie-12345" }, 1);
    assert.equal(bound.keys.find(k => k.id === annieId).quota.consoleAccountEmail, "annie@example.com");

    // 2. Key whose name contains a different email is rejected with 400.
    await assert.rejects(
      () => service.authorizeConsoleSession(otherId, { appSession: "tok-annie-12345" }, 1),
      (err) => err.status === 400 && /不一致/.test(err.message),
    );

    // 3. Key without an email in its name is still rejected with 409 because annie@example.com is already bound to another key.
    await assert.rejects(
      () => service.authorizeConsoleSession(backupId, { appSession: "tok-annie-12345" }, 1),
      (err) => err.status === 409 && /已绑定到/.test(err.message),
    );

    // 4. If a legacy mis-bound key (otherId) holds annie@example.com, authorizing the rightful key (annieId) auto-clears the mis-bound key.
    await repo.updateKeyConsoleSession({ id: annieId, encryptedConsoleSession: null, consoleAccountEmail: null, consoleLastReset: null, updatedBy: 1 });
    await repo.updateKeyConsoleSession({ id: otherId, encryptedConsoleSession: "v1.stale", consoleAccountEmail: "annie@example.com", consoleLastReset: null, updatedBy: 1 });
    const healed = await service.authorizeConsoleSession(annieId, { appSession: "tok-annie-12345" }, 1);
    assert.equal(healed.keys.find(k => k.id === annieId).quota.consoleAccountEmail, "annie@example.com");
    assert.equal(healed.keys.find(k => k.id === otherId).quota.consoleAuthorized, false);
    assert.equal(healed.keys.find(k => k.id === otherId).quota.consoleAccountEmail, null);
  } finally {
    db.close();
  }
});
