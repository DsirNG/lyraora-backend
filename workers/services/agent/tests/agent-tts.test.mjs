import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentTtsError,
  AgentTtsService,
  capSpeechText,
  cleanSpeechText,
  parseAgentTtsConfig,
} from "../.test-build/services/agent-tts-service.js";
import { AgentTtsProviderError } from "../.test-build/interfaces/agent-tts.js";
import { AzureAgentTtsMapper, buildAzureSsml } from "../.test-build/mappers/azure-agent-tts-mapper.js";
import { EdgeAgentTtsMapper } from "../.test-build/mappers/edge-agent-tts-mapper.js";

const NOW = () => new Date("2026-12-15T10:00:00.000Z");

/** In-memory ledger mirroring the D1 conditional-insert semantics. */
class FakeQuota {
  constructor(seedRows = []) {
    this.rows = seedRows.map((row, index) => ({ id: index + 1, status: "success", provider: "azure", ...row }));
    this.nextId = this.rows.length + 1;
  }

  azureSum(predicate) {
    return this.rows
      .filter((row) => row.provider === "azure" && ["reserved", "success"].includes(row.status) && predicate(row))
      .reduce((sum, row) => sum + row.chars, 0);
  }

  async reserveAzure(reservation) {
    const monthly = this.azureSum(
      (row) => row.createdAt >= reservation.monthStart && row.createdAt < reservation.monthEnd,
    );
    if (monthly + reservation.chars > reservation.allowedMonthlyChars) return null;
    if (reservation.dailyCharCap !== null) {
      const daily = this.azureSum(
        (row) => row.userId === reservation.userId
          && row.createdAt >= reservation.dayStart && row.createdAt < reservation.dayEnd,
      );
      if (daily + reservation.chars > reservation.dailyCharCap) return null;
    }
    const id = this.nextId++;
    this.rows.push({
      id, userId: reservation.userId, provider: "azure", voice: reservation.voice,
      chars: reservation.chars, status: "reserved", createdAt: reservation.nowIso,
    });
    return id;
  }

  async recordUsage(record) {
    const id = this.nextId++;
    this.rows.push({ id, ...record, createdAt: record.nowIso });
    return id;
  }

  async markUsage(id, status) {
    const row = this.rows.find((entry) => entry.id === id);
    if (row && row.status === "reserved") row.status = status;
  }
}

function fakeProvider(name, behavior) {
  const calls = [];
  return {
    name,
    calls,
    async synthesize(input) {
      calls.push(input);
      if (behavior instanceof Error) throw behavior;
      return new TextEncoder().encode(`mp3-${name}`).buffer;
    },
  };
}

function serviceWith({ providers, quota = new FakeQuota(), env = {} }) {
  const config = parseAgentTtsConfig({
    AZURE_TTS_ENABLED: "true",
    AZURE_TTS_MONTHLY_CHAR_BUDGET: "1000",
    AZURE_TTS_OWNER_RESERVE_CHARS: "400",
    AZURE_TTS_OWNER_USER_IDS: "7",
    AZURE_TTS_USER_DAILY_CHAR_CAP: "300",
    ...env,
  });
  return new AgentTtsService(config, providers, quota, NOW);
}

test("cleanSpeechText flattens markdown into speakable text", () => {
  const raw = [
    "# 标题",
    "这是 **重点** 和 `hot_topics`，看 [文档](https://example.com/a) ![图](https://example.com/i.png)。",
    "```ts",
    "const secret = 1;",
    "```",
    "| 名称 | 值 |",
    "| --- | --- |",
    "| 甲 | 乙 |",
    "- 第一项",
    "1. 第二项",
  ].join("\n");
  const cleaned = cleanSpeechText(raw);
  assert.match(cleaned, /标题/);
  assert.match(cleaned, /重点/);
  assert.match(cleaned, /hot_topics/);
  assert.match(cleaned, /文档/);
  assert.match(cleaned, /代码部分请看文字回复/);
  assert.match(cleaned, /名称，值/);
  assert.match(cleaned, /甲，乙/);
  assert.match(cleaned, /第一项/);
  assert.doesNotMatch(cleaned, /example\.com|const secret|\*\*|#|\|/);
});

test("capSpeechText truncates at a sentence boundary within the cap", () => {
  const sentence = "这是一个完整的句子。";
  const capped = capSpeechText(sentence.repeat(300));
  assert.ok(Array.from(capped).length <= 1200);
  assert.ok(capped.endsWith("后面内容请看文字回复。"));
  assert.match(capped, /完整的句子。后面内容/);
  assert.equal(capSpeechText("短文本。"), "短文本。");
});

test("voice allowlist and rate range are enforced", async () => {
  const service = serviceWith({ providers: [fakeProvider("azure")] });
  await assert.rejects(
    service.synthesize(7, { text: "你好", voice: "zh-CN-EvilNeural" }),
    (error) => error instanceof AgentTtsError && error.status === 400,
  );
  await assert.rejects(
    service.synthesize(7, { text: "你好", rate: 101 }),
    (error) => error instanceof AgentTtsError && error.status === 400,
  );
  await assert.rejects(
    service.synthesize(7, { text: "![图](https://example.com/i.png)" }),
    (error) => error instanceof AgentTtsError && error.status === 400,
  );
});

test("owner reserve: non-owners cannot spend the reserved slice, owners can", async () => {
  // 650 chars already spent this month; non-owner ceiling is 1000-400=600,
  // owner ceiling is the full 1000. A 100-char reply fits only the owner.
  const seed = [{ userId: 9, chars: 650, createdAt: "2026-12-02T00:00:00.000Z" }];
  const text = "好".repeat(100);
  const guestService = serviceWith({ providers: [fakeProvider("azure")], quota: new FakeQuota(seed) });
  await assert.rejects(
    guestService.synthesize(9, { text }),
    (error) => error instanceof AgentTtsError && error.status === 429,
  );
  const ownerService = serviceWith({ providers: [fakeProvider("azure")], quota: new FakeQuota(seed) });
  const result = await ownerService.synthesize(7, { text });
  assert.equal(result.provider, "azure");
  assert.equal(result.chars, 100);
});

test("per-user daily cap blocks non-owners and exempts owners", async () => {
  const seed = [{ userId: 9, chars: 250, createdAt: "2026-12-15T01:00:00.000Z" }];
  const text = "好".repeat(100); // 250 + 100 > 300 daily cap
  const guestService = serviceWith({ providers: [fakeProvider("azure")], quota: new FakeQuota(seed) });
  await assert.rejects(
    guestService.synthesize(9, { text }),
    (error) => error instanceof AgentTtsError && error.status === 429,
  );
  const ownerSeed = [{ userId: 7, chars: 250, createdAt: "2026-12-15T01:00:00.000Z" }];
  const ownerService = serviceWith({ providers: [fakeProvider("azure")], quota: new FakeQuota(ownerSeed) });
  assert.equal((await ownerService.synthesize(7, { text })).provider, "azure");
});

test("Azure 429 falls through to Edge; Edge usage is recorded, not charged to Azure", async () => {
  const quota = new FakeQuota();
  const azure = fakeProvider("azure", new AgentTtsProviderError("azure", "quota", "limited"));
  const edge = fakeProvider("edge");
  const service = serviceWith({ providers: [azure, edge], quota });
  const result = await service.synthesize(7, { text: "你好世界" });
  assert.equal(result.provider, "edge");
  assert.equal(quota.rows.find((row) => row.provider === "azure").status, "failed");
  assert.equal(quota.rows.find((row) => row.provider === "edge").status, "success");
});

test("quota-blocked Azure still tries Edge before giving up", async () => {
  const seed = [{ userId: 9, chars: 1000, createdAt: "2026-12-02T00:00:00.000Z" }];
  const service = serviceWith({
    providers: [fakeProvider("azure"), fakeProvider("edge")],
    quota: new FakeQuota(seed),
  });
  assert.equal((await service.synthesize(7, { text: "你好" })).provider, "edge");
});

test("all providers failing yields 503; disabled feature yields 503", async () => {
  const failing = serviceWith({
    providers: [
      fakeProvider("azure", new AgentTtsProviderError("azure", "unavailable", "down")),
      fakeProvider("edge", new AgentTtsProviderError("edge", "unavailable", "down")),
    ],
  });
  await assert.rejects(
    failing.synthesize(7, { text: "你好" }),
    (error) => error instanceof AgentTtsError && error.status === 503,
  );
  const disabled = serviceWith({
    providers: [fakeProvider("azure")],
    env: { AZURE_TTS_ENABLED: "false" },
  });
  await assert.rejects(
    disabled.synthesize(7, { text: "你好" }),
    (error) => error instanceof AgentTtsError && error.status === 503,
  );
});

test("SSML escapes text and formats rate; Azure mapper maps 429 without leaking body", async () => {
  const ssml = buildAzureSsml(`a < b & "c"`, "zh-CN-XiaoxiaoNeural", 10);
  assert.match(ssml, /a &lt; b &amp; &quot;c&quot;/);
  assert.match(ssml, /rate="\+10%"/);
  assert.match(ssml, /xml:lang="zh-CN"/);

  const seen = [];
  const mapper = new AzureAgentTtsMapper("test-key", "eastasia", async (url, init) => {
    seen.push({ url, init });
    return new Response("vendor detail with test-key", { status: 429 });
  });
  await assert.rejects(
    mapper.synthesize({ text: "你好", voice: "zh-CN-XiaoxiaoNeural", ratePercent: 0 }),
    (error) => error instanceof AgentTtsProviderError
      && error.kind === "quota"
      && !error.message.includes("test-key"),
  );
  assert.equal(seen[0].url, "https://eastasia.tts.speech.microsoft.com/cognitiveservices/v1");
  assert.equal(seen[0].init.headers["Ocp-Apim-Subscription-Key"], "test-key");
  assert.equal(seen[0].init.headers["X-Microsoft-OutputFormat"], "audio-24khz-48kbitrate-mono-mp3");
});

test("Edge mapper posts JSON with Bearer token", async () => {
  const seen = [];
  const mapper = new EdgeAgentTtsMapper("https://tts.example/synthesize", "edge-token", async (url, init) => {
    seen.push({ url, init });
    return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  });
  const audio = await mapper.synthesize({ text: "你好", voice: "zh-CN-YunxiNeural", ratePercent: -10 });
  assert.equal(audio.byteLength, 3);
  assert.equal(seen[0].init.headers.Authorization, "Bearer edge-token");
  assert.deepEqual(JSON.parse(seen[0].init.body), { text: "你好", voice: "zh-CN-YunxiNeural", rate: -10 });
});
