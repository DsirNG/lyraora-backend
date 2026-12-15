/** Skill lifecycle: AgentSkillService on top of the REAL D1AgentSkillMapper (in-memory SQLite). */
import test from "node:test";
import assert from "node:assert/strict";
import { AgentSkillService, AgentSkillValidationError } from "../src/services/agent-skill-service.js";
import { D1AgentSkillMapper } from "../src/mappers/d1-agent-skill-mapper.js";
import { TestD1 } from "./support/d1.js";

const make = () => { const db = new TestD1(); return { db, svc: new AgentSkillService(new D1AgentSkillMapper(db as any)) }; };
const input = (over: Record<string, unknown> = {}) => ({ skillKey: "weekly-report", name: "周报", description: "生成周报", instructions: "步骤一：查询文章。步骤二：整理成周报。", toolNames: ["query_posts"], ...over }) as any;

test("auto-learned skills can never carry publish_post", async () => {
  const { svc } = make();
  const saved = await svc.upsertAuto(1, input({ toolNames: ["query_posts", "publish_post"] }), 1);
  assert.deepEqual(JSON.parse(saved.toolNamesJson), ["query_posts"]);
});

test("manual create rejects unregistered tools and malformed keys", async () => {
  const { svc } = make();
  await assert.rejects(() => svc.create(1, input({ toolNames: ["rm_rf"] })), AgentSkillValidationError);
  await assert.rejects(() => svc.create(1, input({ skillKey: "Bad Key" })), AgentSkillValidationError);
});

test("each save creates a new version; only one version is ACTIVE for auto skills", async () => {
  const { svc, db } = make();
  await svc.upsertAuto(1, input(), 1);
  await svc.upsertAuto(1, input({ instructions: "新的步骤：先查询，再整理，再输出。" }), 2);
  const active = await db.prepare("SELECT version FROM agent_skill WHERE user_id=1 AND skill_key='weekly-report' AND status='ACTIVE'").all();
  assert.equal(active.results.length, 1);
  assert.equal((active.results[0] as any).version, 2);
});

test("auto-skill cap: never more than 20 ACTIVE auto skills per user", async () => {
  const { svc, db } = make();
  for (let i = 0; i < 30; i++) await svc.upsertAuto(1, input({ skillKey: `auto-skill-${i}` }), 1);
  const n = await db.prepare("SELECT COUNT(*) AS n FROM agent_skill WHERE user_id=1 AND source='AUTO' AND status='ACTIVE'").first<{ n: number }>();
  assert.ok(n!.n <= 20);
});

test("skills are isolated per user (list and archive) while platform built-in skills remain visible to everyone", async () => {
  const { svc } = make();
  const s = await svc.create(1, input());
  const user2Skills = await svc.list(2);
  assert.equal(user2Skills.some((item) => item.skillKey === "weekly-report"), false);
  const builtin = user2Skills.find((item) => item.skillKey === "editorial-cover-design");
  assert.ok(builtin, "built-in editorial-cover-design skill should be listed for every user");
  assert.equal(builtin!.source, "BUILTIN");
  assert.equal(builtin!.id, 0);
  assert.equal(await svc.archive(2, s.id), false);
  assert.equal(await svc.archive(2, builtin!.id), false);
  assert.equal(await svc.archive(1, s.id), true);
});

test("built-in cover design skill contains all four style presets and ranks ahead of auto skills", async () => {
  const { svc } = make();
  for (let i = 0; i < 20; i++) {
    await svc.upsertAuto(1, input({ skillKey: `auto-cover-fill-${i}`, name: `自动技能${i}` }), 1);
  }
  const active = await svc.list(1);
  const builtinIndex = active.findIndex((item) => item.skillKey === "editorial-cover-design");
  const firstAutoIndex = active.findIndex((item) => item.source === "AUTO");
  assert.equal(builtinIndex, 0, "built-in skill should rank ahead of auto-learned skills");
  assert.ok(firstAutoIndex > builtinIndex);
  const builtin = active[builtinIndex];
  assert.match(builtin.instructions, /Sculptural Glass/);
  assert.match(builtin.instructions, /Architectural Light/);
  assert.match(builtin.instructions, /Flowing Silk/);
  assert.match(builtin.instructions, /Matte Ceramic 3D/);
  assert.deepEqual(JSON.parse(builtin.toolNamesJson), ["image_generate"]);
});

test("user-defined skill with the same skillKey overrides the built-in default", async () => {
  const { svc } = make();
  await svc.create(1, input({
    skillKey: "editorial-cover-design",
    name: "我的自定义封面设计",
    instructions: "只使用暗黑极简风格。",
    toolNames: ["image_generate"],
  }));
  const active = await svc.list(1);
  const matches = active.filter((item) => item.skillKey === "editorial-cover-design");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].name, "我的自定义封面设计");
  assert.notEqual(matches[0].source, "BUILTIN");
});

test("self-learning never archives or replaces a skill the user wrote by hand, and manual skills sort ahead of auto skills", async () => {
  const { svc } = make();
  for (let i = 0; i < 20; i++) {
    await svc.upsertAuto(1, input({ skillKey: `a-auto-${i}`, name: `自动技能${i}` }), 1);
  }
  await svc.create(1, input({ skillKey: "z-weekly-report", name: "我手写的周报", toolNames: ["query_posts", "publish_post"] }));
  await svc.upsertAuto(1, input({ skillKey: "z-weekly-report", name: "自动生成的周报" }), 5);
  const active = await svc.list(1);
  const manual = active.find((s) => s.name === "我手写的周报");
  assert.ok(manual, "manual skill was archived by the auto-learning upsert");
  assert.ok(JSON.parse(manual!.toolNamesJson).includes("publish_post"), "manual skill lost publish_post");
  assert.equal(active[0].skillKey, "z-weekly-report", "manual skills must rank ahead of auto skills even with alphabetically later keys");
});
