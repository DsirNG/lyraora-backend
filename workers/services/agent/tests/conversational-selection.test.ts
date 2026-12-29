import assert from "node:assert/strict";
import test from "node:test";
import { call, turnFixture } from "./support/turn-fixture.js";
import { AgentToolRouter } from "../src/services/agent-tool-router.js";

test("a numbered style choice can ask for missing input without automatic tool discovery", async t => {
  const { db, runs } = turnFixture(t);
  const offer = runs(["请选择封面风格：1. 苹果磨砂玻璃 3D；2. 极简。还需要文章主题。"]);
  const first = await offer.claimTurn(42, 7, "帮我制作封面，先选风格", []);
  assert.equal((await offer.executeTurn(42, 7, first, () => {})).ok, true);
  const service = runs(["已选第 1 种：苹果磨砂玻璃 3D。请提供文章主题或标题。"]);
  const model = (service as any).callModel;
  let prompt = "";
  t.mock.method(service as any, "callModel", async (...args: any[]) => {
    prompt = JSON.stringify(args[1]);
    return model(...args);
  });
  const version = await service.claimTurn(42, 7, "1", []);
  const events: string[] = [];
  assert.equal((await service.executeTurn(42, 7, version, event => { events.push(event); })).ok, true);
  assert.equal(events.some(event => event === "tool_start"), false);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM agent_tool_invocation").get()?.n, 0);
  assert.match(prompt, /numbered option already present in the conversation/);
  assert.match(prompt, /required inputs available/);
});

test("a short confirmation can still execute a specified tool when the inputs are available", async t => {
  const { db, runs } = turnFixture(t);
  const offer = runs(["输入 1，查询当前对话历史。"]);
  const first = await offer.claimTurn(42, 7, "我要查当前对话历史", []);
  await offer.executeTurn(42, 7, first, () => {});
  const service = runs([[call("recall_history", { query: "对话历史" })], "已经查询对话历史。"]);
  const version = await service.claimTurn(42, 7, "1", []);
  assert.equal((await service.executeTurn(42, 7, version, () => {})).ok, true);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM agent_tool_invocation WHERE tool_name='recall_history' AND status='SUCCEEDED'").get()?.n, 1);
});

test("large catalogs retain on-demand discovery without prescribing it for every turn", async () => {
  const definitions = Array.from({ length: 100 }, (_, index) => ({
    name: `mcp__example__tool_${index}`, description: `Inspect item ${index}`, parameters: { type: "object" },
  }));
  const router = new AgentToolRouter(definitions, "1");
  assert.match(router.directory(), /Only when the current request requires an unavailable capability/);
  const result = await router.searcher.execute({} as any, { query: definitions[99].name });
  assert.equal((result.data as any).matches[0].name, definitions[99].name);
  await router.loader.execute({} as any, { names: [definitions[99].name] });
  assert.ok(router.visible().some(tool => tool.name === definitions[99].name));
});
