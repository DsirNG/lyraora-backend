import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { AgentTtsSettingsService } from "../.test-build/services/agent-tts-settings-service.js";
import { handleAgentTtsSettingsRequest } from "../.test-build/controllers/agent-tts-settings-controller.js";
import { D1AgentTtsSettingsMapper } from "../.test-build/mappers/d1-agent-tts-settings-mapper.js";

const NOW = () => new Date("2026-12-15T10:00:00.000Z");
const BASE = {
  enabled: true,
  region: "eastasia",
  defaultVoice: "zh-CN-XiaoxiaoNeural",
  monthlyCharBudget: 450000,
  ownerReserveChars: 150000,
  userDailyCharCap: 20000,
  ownerUserIds: [7],
};

function fixture(env = {}) {
  let row = null;
  const repository = {
    async find() { return row; },
    async save(input) { row = { ...input, updatedAt: "2026-12-15T10:00:00Z" }; },
    async monthAzureUsage() { return 12345; },
  };
  const service = new AgentTtsSettingsService(repository, {
    AGENT_MCP_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    ...env,
  }, NOW);
  return { service, get row() { return row; } };
}

test("admin voice settings encrypt the Azure key, mask it, and drive runtime", async () => {
  const f = fixture();
  const initial = await f.service.view();
  assert.equal(initial.enabled, false);
  assert.equal(initial.apiKeyConfigured, false);
  assert.equal(initial.region, "eastasia");
  assert.equal(initial.monthlyCharBudget, 450000);
  assert.equal(initial.source, "unconfigured");
  assert.equal(initial.monthUsedChars, 12345);

  await assert.rejects(f.service.save({ ...BASE }, 42), { status: 400 }); // enabled without key
  const saved = await f.service.save({ ...BASE, apiKey: "azure-test-key-1234" }, 42);
  assert.ok(f.row.encryptedApiKey.startsWith("v1."));
  assert.ok(!JSON.stringify(f.row).includes("azure-test-key-1234"));
  assert.ok(!JSON.stringify(saved).includes("azure-test-key-1234"));
  assert.equal(saved.apiKeyConfigured, true);
  assert.equal(saved.apiKeyHint, "azur••••1234");
  assert.equal(saved.source, "admin");
  assert.deepEqual(saved.ownerUserIds, [7]);

  const runtime = await f.service.runtime();
  assert.equal(runtime.azureKey, "azure-test-key-1234");
  assert.equal(runtime.azureRegion, "eastasia");
  assert.equal(runtime.config.enabled, true);
  assert.ok(runtime.config.ownerUserIds.has(7));

  // Empty key keeps the stored one; rotation replaces it; clear removes it.
  const original = f.row.encryptedApiKey;
  await f.service.save({ ...BASE, enabled: false, apiKey: "" }, 42);
  assert.equal(f.row.encryptedApiKey, original);
  assert.equal((await f.service.runtime()).config.enabled, false);
  await f.service.save({ ...BASE, apiKey: "azure-rotated-key-9876" }, 42);
  assert.notEqual(f.row.encryptedApiKey, original);
  assert.equal((await f.service.runtime()).azureKey, "azure-rotated-key-9876");
  await f.service.save({ ...BASE, enabled: false, clearApiKey: true }, 42);
  assert.equal(f.row.encryptedApiKey, null);
  assert.equal((await f.service.view()).apiKeyConfigured, false);
  assert.equal((await f.service.runtime()).azureKey, undefined);
});

test("admin row overrides env fallback, including disable and cleared key", async () => {
  const f = fixture({ AZURE_SPEECH_KEY: "env-azure-key-5555", AZURE_SPEECH_REGION: "southeastasia", AZURE_TTS_ENABLED: "true" });
  const before = await f.service.view();
  assert.equal(before.source, "environment");
  assert.equal(before.region, "southeastasia");
  assert.equal((await f.service.runtime()).azureKey, "env-azure-key-5555");

  // First save without a key adopts the env key into encrypted storage.
  await f.service.save({ ...BASE, region: "southeastasia" }, 42);
  assert.ok(f.row.encryptedApiKey.startsWith("v1."));
  assert.equal((await f.service.runtime()).azureKey, "env-azure-key-5555");

  await f.service.save({ ...BASE, enabled: false, clearApiKey: true }, 42);
  const runtime = await f.service.runtime();
  assert.equal(runtime.config.enabled, false);
  assert.equal(runtime.azureKey, undefined); // env key must not resurrect
});

test("voice settings validation rejects bad region, voice, budgets, and owner ids", async () => {
  const f = fixture();
  await assert.rejects(f.service.save({ ...BASE, apiKey: "k", region: "moon-1" }, 42), { status: 400 });
  await assert.rejects(f.service.save({ ...BASE, apiKey: "k", defaultVoice: "xx-YY-Nope" }, 42), { status: 400 });
  await assert.rejects(f.service.save({ ...BASE, apiKey: "k", monthlyCharBudget: -1 }, 42), { status: 400 });
  await assert.rejects(f.service.save({ ...BASE, apiKey: "k", ownerReserveChars: 450001 }, 42), { status: 400 });
  await assert.rejects(f.service.save({ ...BASE, apiKey: "k", userDailyCharCap: 1.5 }, 42), { status: 400 });
  await assert.rejects(f.service.save({ ...BASE, apiKey: "k", ownerUserIds: [0] }, 42), { status: 400 });
  await assert.rejects(f.service.save({ ...BASE, apiKey: "k", clearApiKey: true }, 42), { status: 400 });
  await assert.rejects(f.service.save({ ...BASE, apiKey: "has space" }, 42), { status: 400 });
  await assert.rejects(f.service.save({ ...BASE, apiKey: "k", surprise: true }, 42), { status: 400 });
});

test("admin voice endpoint requires admin and shapes responses", async () => {
  const f = fixture();
  const make = (method, body) => new Request("https://agent.test/api/admin/agent-voice", {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const denied = { async currentAdminUserId() { return Response.json({ code: 403, message: "forbidden", data: null }, { status: 403 }); } };
  assert.equal((await handleAgentTtsSettingsRequest(make("GET"), f.service, denied)).status, 403);
  const auth = { async currentAdminUserId() { return 42; } };
  const saved = await handleAgentTtsSettingsRequest(make("PUT", { ...BASE, apiKey: "azure-test-key-1234" }), f.service, auth);
  assert.equal(saved.status, 200);
  const payload = await saved.json();
  assert.equal(payload.data.apiKeyConfigured, true);
  assert.ok(!JSON.stringify(payload).includes("azure-test-key-1234"));
  assert.equal((await handleAgentTtsSettingsRequest(make("DELETE"), f.service, auth)).status, 405);
  assert.equal(await handleAgentTtsSettingsRequest(
    new Request("https://agent.test/api/agent/tts/synthesize", { method: "POST" }), f.service, auth), null);
});

test("D1 mapper round-trips settings and month usage through migrations 0034+0035", async () => {
  const db = new DatabaseSync(":memory:");
  for (const file of ["0034_agent_tts_usage.sql", "0035_agent_tts_settings.sql"]) {
    db.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
  }
  db.prepare("INSERT INTO agent_tts_usage (user_id, provider, voice, chars, status, created_at) VALUES (7, 'azure', 'zh-CN-XiaoxiaoNeural', 300, 'success', '2026-12-03T00:00:00.000Z')").run();
  db.prepare("INSERT INTO agent_tts_usage (user_id, provider, voice, chars, status, created_at) VALUES (7, 'azure', 'zh-CN-XiaoxiaoNeural', 999, 'failed', '2026-12-03T00:00:00.000Z')").run();
  const d1 = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        bind(...args) { this.args = args; return this; },
        async first() { return stmt.get(...(this.args ?? [])) ?? null; },
        async run() { return stmt.run(...(this.args ?? [])); },
      };
    },
  };
  const mapper = new D1AgentTtsSettingsMapper(d1);
  assert.equal(await mapper.find(), null);
  await mapper.save({
    enabled: true, encryptedApiKey: "v1.abc.def", region: "eastasia",
    defaultVoice: "zh-CN-YunxiNeural", monthlyCharBudget: 450000,
    ownerReserveChars: 150000, userDailyCharCap: 20000, ownerUserIds: [7, 9], updatedBy: 42,
  });
  const row = await mapper.find();
  assert.equal(row.enabled, true);
  assert.equal(row.defaultVoice, "zh-CN-YunxiNeural");
  assert.deepEqual(row.ownerUserIds, [7, 9]);
  assert.equal(await mapper.monthAzureUsage("2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"), 300);
});
