/**
 * P0 - Conversation compaction.
 *
 * Exercises both the real `D1AgentRunMapper.recentMessages()` on in-memory SQLite
 * and the production `compactHistory()` function directly (no duplicated logic).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { D1AgentRunMapper } from "../src/mappers/d1-agent-run-mapper.js";
import { compactHistory } from "../src/services/agent-compaction.js";
import { TestD1 } from "./support/d1.js";
import { characterization, msgTag } from "./support/helpers.js";

async function setup() {
  const db = new TestD1();
  const mapper = new D1AgentRunMapper(db as any);
  const conv = await db.prepare("INSERT INTO agent_conversation(user_id,title,status) VALUES (1,'t','ready') RETURNING id").first<{ id: number }>();
  return { db, mapper, convId: conv!.id };
}

type Env = Awaited<ReturnType<typeof setup>>;

/** One full turn: claim -> read history -> compactHistory -> "call model" -> finish. Returns what the model sees. */
async function runTurn(env: Env, userText: string, answerText = "ok") {
  const { mapper, convId } = env;
  const runVersion = (await mapper.claimTurn(1, convId, userText, []))!;
  const history = await mapper.recentMessages(convId);
  const compaction = await compactHistory(history);
  if (compaction.compacted && compaction.serializedCompaction) {
    await mapper.saveSpecialMessage(1, convId, runVersion, "compaction", compaction.serializedCompaction);
  }
  const effective = compaction.effectiveHistory;
  const visible = effective.map((m) => m.content).join("\n");
  await mapper.finishTurn(1, convId, runVersion, answerText);
  return { visible, effective, compactedThisTurn: compaction.compacted };
}

async function drive(env: Env, turns: number, textFor: (n: number) => string = (n) => `${msgTag(n)} 用户第${n}轮的消息`) {
  let last = await runTurn(env, textFor(1), "回复编号1");
  for (let n = 2; n <= turns; n++) last = await runTurn(env, textFor(n), `回复编号${n}`);
  return last;
}

// ---------------------------------------------------------------- guards
characterization("compaction-trigger", "first compaction fires at 36+ history messages (turn 19) and includes the current user message", async () => {
  const env = await setup();
  const r = await drive(env, 19);
  assert.equal(r.compactedThisTurn, true);
  assert.ok(r.visible.includes(msgTag(19)), "current user message must be visible in the compaction turn");
  assert.ok(r.visible.includes("[早期对话摘要]"));
});

test("recentMessages never returns another conversation's messages", async () => {
  const env = await setup();
  const other = await env.db.prepare("INSERT INTO agent_conversation(user_id,title,status) VALUES (2,'x','ready') RETURNING id").first<{ id: number }>();
  await env.mapper.claimTurn(2, other!.id, "SECRET-OF-USER-2", []);
  await drive(env, 3);
  const rows = await env.mapper.recentMessages(env.convId);
  assert.ok(rows.every((r) => !r.content.includes("SECRET-OF-USER-2")));
});

test("recentMessages returns at most 40 rows by default and scales up when explicit limit is passed", async () => {
  const env = await setup();
  for (let i = 0; i < 180; i++) {
    await env.db.prepare("INSERT INTO agent_message(conversation_id,run_version,role,kind,content) VALUES (?,1,'user','message',?)").bind(env.convId, `m${i}`).run();
  }
  assert.equal((await env.mapper.recentMessages(env.convId)).length, 40);
  const wide = await env.mapper.recentMessages(env.convId, 160);
  assert.equal(wide.length, 160);
  assert.equal(wide[0]?.content, "m0");
  assert.equal(wide.at(-1)?.content, "m179");
});

test("messages kept in the compaction turn remain visible on the next turn and through 60 turns", async () => {
  const env = await setup();
  await drive(env, 19);
  const next = await runTurn(env, `${msgTag(20)} 下一轮`);
  assert.ok(next.visible.includes(msgTag(19)), "latest user request before compaction vanished from context");
  assert.ok(next.visible.includes(msgTag(15)), "recent turns 11-18 vanished from context");

  const r60 = await drive(env, 40, (n) => `${msgTag(20 + n)} 后续第${n}轮`);
  assert.ok(r60.effective.length >= 15, "60-turn conversation must retain full recent window instead of collapsing to 3 rows");
});

test("info from the first summary survives subsequent compactions (rolling summary)", async () => {
  const env = await setup();
  const text = (n: number) => (n === 3 ? `[[NEEDLE-ALPHA]] 早期关键约束：报告必须用繁体中文` : `${msgTag(n)} 第${n}轮`);
  const r = await drive(env, 45, text);
  assert.ok(r.visible.includes("NEEDLE-ALPHA"), "early constraint lost after subsequent compactions");
});

test("summary keeps key facts located beyond the first 120 characters of a message", async () => {
  const env = await setup();
  const filler = "这是一段互不重复的项目背景说明文字，介绍当前团队的架构演进历史与人员分工情况。".repeat(25);
  const text = (n: number) => (n === 5 ? `${filler}[[NEEDLE-BETA]] 预算上限是 12 万元，必须在月底前交付。` : `${msgTag(n)} 第${n}轮`);
  const r = await drive(env, 20, text);
  assert.ok(r.visible.includes("NEEDLE-BETA"), "fact after char 120 was truncated out of the summary");
});

test("compaction is triggered by character budget, not only by message count", async () => {
  const env = await setup();
  const big = (n: number) => `${msgTag(n)} ${"长文本".repeat(10_000)}`;
  const r = await drive(env, 12, big);
  assert.ok(r.visible.length <= 100_000, `context grew to ${r.visible.length} chars with no compaction`);
});
