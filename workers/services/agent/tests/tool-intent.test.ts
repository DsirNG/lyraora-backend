import test from "node:test";
import assert from "node:assert/strict";
import { D1AgentConversationMapper } from "../src/mappers/d1-agent-conversation-mapper.js";
import { call, turnFixture } from "./support/turn-fixture.js";
import { AgentContentToolsService } from "../src/services/agent-content-tools-service.js";
import { createContentMutationTool } from "../src/services/agent-content-tool-adapters.js";
import { ContentAgentToolsMapper } from "../src/mappers/content-agent-tools-mapper.js";

const draft = { categoryId: "ai", title: "Agent", content: "Body" };
function contentFixture() {
  const requests: { path: string; key: string | null; body: Record<string, unknown> }[] = [];
  const content = new AgentContentToolsService(new ContentAgentToolsMapper({
    CONTENT_AUTOMATION_SERVICE_URL: "https://local.invalid", CONTENT_AUTOMATION_SERVICE_TOKEN: "fixture",
    CONTENT_AUTOMATION_SERVICE: { async fetch(request: Request) {
      if (new URL(request.url).pathname === "/api/blog/categories" && request.method === "GET")
        return Response.json({code:200, data:[{id:"ai",name:"人工智能"}]});
      requests.push({ path: new URL(request.url).pathname, key: request.headers.get("idempotency-key"), body: await request.json() });
      return Response.json({ code: 200, data: { id: 55, title: draft.title } });
    } },
  }));
  return { content, requests };
}

test("replayed draft and series creation pass the action key through the actual Content adapter", async () => {
  const { content, requests } = contentFixture();
  const ctx = { userId: 42, conversationId: 7, runVersion: 1, invocationId: "inv-1", idempotencyKey: "action-1", signal: new AbortController().signal };
  const save = createContentMutationTool(content, 42, "create_blog_draft");
  await save.execute(ctx, draft);
  await save.execute(ctx, draft);
  await createContentMutationTool(content, 42, "create_plan_series").execute({ ...ctx, idempotencyKey: "action-2" }, {topic: "Testing", days: 3});
  assert.deepEqual(requests.map(r => r.key), ["action-1", "action-1", null]);
  assert.equal(requests[2].body.clientRequestId, "action-2");
  assert.equal(requests[0].body.categoryId, "ai");
  assert.equal(requests[0].path, "/api/blog/posts");
});

for (const fault of ["RAISE(ABORT,'journal unavailable')", "RAISE(IGNORE)"]) {
  test(`no Content mutation if intent persistence fails: ${fault}`, async t => {
    const { db, repo, runs } = turnFixture(t);
    const { content, requests } = contentFixture();
    db.raw.exec(`CREATE TRIGGER journal_fault BEFORE INSERT ON agent_tool_invocation BEGIN SELECT ${fault}; END`);
    const service = runs([[call("create_blog_draft", draft)], "saved"], content);
    const version = await service.claimTurn(42, 7, "Save a draft", []);
    const result = await service.executeTurn(42, 7, version, () => {});
    assert.equal(requests.length, 0);
    assert.equal(result.ok, false);
    assert.equal((await repo.findOwnedConversation(42, 7))?.status, "failed");
  });
}

test("the persisted action id is the downstream key, and another user turn gets a new identity", async t => {
  const { db, runs } = turnFixture(t);
  const { content, requests } = contentFixture();
  for (let i = 0; i < 2; i++) {
    const service = runs([[call("create_blog_draft", draft)], "saved"], content);
    const version = await service.claimTurn(42, 7, "Save a draft", []);
    assert.equal((await service.executeTurn(42, 7, version, () => {})).ok, true);
  }
  const journal = db.raw.prepare("SELECT invocation_id, status FROM agent_tool_invocation ORDER BY id").all();
  assert.equal(journal.length, 2);
  assert.ok(journal.every(row => row.status === "SUCCEEDED"));
  assert.notEqual(journal[0].invocation_id, journal[1].invocation_id);
  assert.deepEqual(requests.map(r => r.key), journal.map(r => r.invocation_id));
});

test("a lost receipt after a Content write stays UNKNOWN and cannot trigger a second model action", async t => {
  const { db, repo, runs } = turnFixture(t);
  const { content, requests } = contentFixture();
  db.raw.exec(`CREATE TRIGGER lost_receipt BEFORE UPDATE ON agent_tool_invocation
    WHEN NEW.status='SUCCEEDED' BEGIN SELECT RAISE(ABORT,'receipt unavailable'); END`);
  const service = runs([[call("create_blog_draft", draft)], "saved"], content);
  const version = await service.claimTurn(42, 7, "Save a draft", []);
  const result = await service.executeTurn(42, 7, version, () => {});
  assert.equal(requests.length, 1);
  assert.equal(result.ok, false);
  assert.equal(db.raw.prepare("SELECT status FROM agent_tool_invocation").get()?.status, "UNKNOWN");
  const context = await repo.recentToolResults(7) as any[];
  assert.equal(context.length, 1);
  assert.equal(context[0].result.outcomeUnknown, true);
  const workspace = await new D1AgentConversationMapper(db as any).listWorkspaceResults(7, 42);
  assert.deepEqual(workspace.map(row => row.eventType), ["tool_unknown"]);
});

test("a delivery replay cannot create a second draft even if the model regenerated its call id and reordered fields", async t => {
  const { db, repo, runs } = turnFixture(t);
  const { content, requests } = contentFixture();
  const service = runs([[call("create_blog_draft", draft)], "first"], content);
  const version = await service.claimTurn(42, 7, "Save a draft", []);
  const finish = repo.finishTurn.bind(repo);
  const fail = repo.failTurn.bind(repo);
  // Model a worker that disappeared after the tool receipt but before a terminal write.
  repo.finishTurn = repo.failTurn = async () => { throw new Error("interrupted"); };
  await assert.rejects(service.executeTurn(42, 7, version, () => {}), /interrupted/);
  repo.finishTurn = finish;
  repo.failTurn = fail;
  const retry = runs([[call("create_blog_draft", { content: draft.content, title: draft.title, categoryId: draft.categoryId })], "second"], content);
  await retry.executeTurn(42, 7, version, () => {});
  assert.equal(requests.length, 1);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM agent_tool_invocation WHERE status='SUCCEEDED'").get()?.n, 1);
});

for (const invalid of [call('missing_tool', {}), { ...call('query_posts', {}), arguments: '{' }]) {
  test(`batch preflight rejects ${invalid.name} before the first content write`, async t => {
    const { db, runs } = turnFixture(t);
    const { content, requests } = contentFixture();
    const service = runs([[call('create_blog_draft', draft), invalid]], content);
    const version = await service.claimTurn(42, 7, 'batch', []);
    assert.equal((await service.executeTurn(42, 7, version, () => {})).ok, false);
    assert.equal(requests.length, 0);
    assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM agent_tool_invocation').get()?.n, 0);
  });
}
