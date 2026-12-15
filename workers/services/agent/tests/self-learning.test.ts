/** Post-turn self-learning (agent-self-learning-service.ts). The model endpoint is a stubbed global fetch. */
import test from "node:test";
import assert from "node:assert/strict";
import { AgentSelfLearningService, type TurnLearningSnapshot } from "../src/services/agent-self-learning-service.js";

const snap = (over: Partial<TurnLearningSnapshot> = {}): TurnLearningSnapshot => ({
  userId: 1, conversationId: 1, runVersion: 1, userPrompt: "记住：以后回答都用中文", finalAnswer: "好的",
  toolsUsed: [], hadToolSelfHeal: false, hadWeakQuizItems: false, ...over,
});

function harness(extraction: unknown, existing: { memoryKey: string; kind: string }[] = []) {
  const captured: { body?: any } = {};
  const saved: any[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    captured.body = JSON.parse(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(extraction) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
      { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const memory: any = {
    listSummary: async (_u: number, limit: number) => existing.slice(0, limit),
    remember: async (...a: any[]) => { saved.push(a); return { memoryKey: a[1] }; },
  };
  const gateway: any = { candidates: async () => ({ managed: true, endpoints: [{ apiStyle: "CHAT_COMPLETIONS", baseUrl: "https://llm.test/v1", model: "m", apiKey: "k" }] }) };
  const billing: any = { chargeTokens: async () => {} };
  return { svc: new AgentSelfLearningService(gateway, billing, memory, undefined), captured, saved, restore: () => { globalThis.fetch = original; } };
}
const mem = (memoryKey: string, content: string) => ({ memoryKey, kind: "PREFERENCE", content, tags: "t" });

test("shouldReflect: casual chat, empty and secret-bearing prompts never trigger a model call", () => {
  assert.equal(AgentSelfLearningService.shouldReflect(snap({ userPrompt: "你好" })), false);
  assert.equal(AgentSelfLearningService.shouldReflect(snap({ userPrompt: "今天天气怎么样呢" })), false);
  assert.equal(AgentSelfLearningService.shouldReflect(snap({ userPrompt: "记住 password: hunter2" })), false);
});

test("shouldReflect: corrections, self-healed tool errors and multi-tool workflows trigger", () => {
  assert.equal(AgentSelfLearningService.shouldReflect(snap({ userPrompt: "不对，以后别再用这种格式" })), true);
  assert.equal(AgentSelfLearningService.shouldReflect(snap({ userPrompt: "查一下文章", hadToolSelfHeal: true })), true);
  assert.equal(AgentSelfLearningService.shouldReflect(snap({ userPrompt: "查一下并整理", toolsUsed: ["query_posts", "create_blog_draft"] })), true);
  assert.equal(AgentSelfLearningService.shouldReflect(snap({ userPrompt: "随便聊聊天气", toolsUsed: ["remember", "recall_memory"] })), false);
});

test("saves at most 3 memories, truncates content to 1200 chars, normalises keys", async () => {
  const h = harness({ memories: [mem("Key One!", "x".repeat(2000)), mem("b-two", "b"), mem("c-three", "c"), mem("d-four", "d")], skill: null });
  const r = await h.svc.reflectTurnQuietly(snap());
  h.restore();
  assert.equal(r.memoriesSaved, 3);
  assert.equal(h.saved[0][1], "key-one");
  assert.equal(h.saved[0][3].length, 1200);
});

test("memory content containing an sk- key or password is skipped", async () => {
  const h = harness({ memories: [mem("leak-1", "用 sk-abcdefghijklmnopqrstuvwxyz 调用"), mem("leak-2", "password: hunter2"), mem("ok-one", "喜欢中文回答")], skill: null });
  const r = await h.svc.reflectTurnQuietly(snap());
  h.restore();
  assert.equal(r.memoriesSaved, 1);
  assert.equal(h.saved[0][1], "ok-one");
});

test("model/network failure never throws into the foreground turn", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("network down"); }) as typeof fetch;
  const gateway: any = { candidates: async () => ({ endpoints: [{ apiStyle: "CHAT_COMPLETIONS", baseUrl: "https://x/v1", model: "m", apiKey: "k" }] }) };
  const svc = new AgentSelfLearningService(gateway, { chargeTokens: async () => {} } as any, { listSummary: async () => [], remember: async () => ({ memoryKey: "k" }) } as any);
  const r = await svc.reflectTurnQuietly(snap());
  globalThis.fetch = original;
  assert.equal(r.reflected, false);
});

test("the extraction model sees ALL existing memory keys (up to the 200 cap) so it can reuse them", async () => {
  const existing = Array.from({ length: 80 }, (_, i) => ({ memoryKey: `topic-${i}`, kind: "PREFERENCE" }));
  const h = harness({ memories: [], skill: null }, existing);
  await h.svc.reflectTurnQuietly(snap());
  h.restore();
  const userContent = JSON.parse(h.captured.body.messages[1].content);
  assert.equal(userContent.existingMemoryKeys.length, 80);
});

test("GitHub/AWS style tokens are never persisted as memory", async () => {
  const h = harness({ memories: [mem("github-token", "用户的仓库令牌 ghp_abcdefghijklmnopqrstuvwxyz0123456789")], skill: null });
  const r = await h.svc.reflectTurnQuietly(snap());
  h.restore();
  assert.equal(r.memoriesSaved, 0);
});

test("government-ID style numbers are never persisted as memory", async () => {
  const h = harness({ memories: [mem("user-id-number", "用户身份证号 110101199003071234")], skill: null });
  const r = await h.svc.reflectTurnQuietly(snap());
  h.restore();
  assert.equal(r.memoriesSaved, 0);
});

test("a token pasted in the user prompt stops reflection entirely", () => {
  assert.equal(AgentSelfLearningService.shouldReflect(snap({ userPrompt: "记住 我的令牌是 ghp_abcdefghijklmnopqrstuvwxyz0123456789" })), false);
});
