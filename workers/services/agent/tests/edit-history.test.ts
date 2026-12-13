import test from "node:test";
import assert from "node:assert/strict";
import { D1AgentConversationMapper } from "../src/mappers/d1-agent-conversation-mapper.js";
import { turnFixture } from "./support/turn-fixture.js";

function history(t: import("node:test").TestContext) {
  const { db, repo } = turnFixture(t);
  const chat = new D1AgentConversationMapper(db as any);
  db.raw.exec(`UPDATE agent_conversation SET run_version=2 WHERE id=7;
    INSERT INTO agent_message (id,conversation_id,run_version,role,kind,content) VALUES
      (10,7,1,'user','message','first'),(15,7,1,'assistant','answer','answer'),
      (16,7,1,'assistant','compaction','{"summary":"first","coversUntilId":10}'),
      (30,7,2,'user','message','edit this'),(31,7,2,'assistant','answer','keep this');
    INSERT INTO agent_event (conversation_id,run_version,event_type,data_content) VALUES
      (7,1,'tool_end','{"tool":"query_posts","result":{"postId":88}}'),(7,2,'complete','{}');`);
  return { db, chat, repo };
}

test("fork retries inherit only earlier result cards and remap summary coverage, never execution rights", async t => {
  const { db, chat, repo } = history(t);
  db.raw.exec(`INSERT INTO agent_event (conversation_id,run_version,event_type,data_content) VALUES
    (7,2,'tool_end','{"tool":"publish_post"}'), (7,1,'approval_required','{}')`);
  const branch = await chat.fork(42, 7, 30, "edit-retry-123456", "edited");
  assert.ok(branch);
  assert.equal((await chat.fork(42, 7, 30, "edit-retry-123456", "edited"))?.id, branch.id);
  const copied = await chat.listMessages(branch.id);
  assert.equal(JSON.parse(copied[2].content).coversUntilId, copied[0].id);
  assert.deepEqual((await repo.recentMessages(branch.id)).map(m => m.content), ["[早期对话摘要]\nfirst", "answer"]);
  assert.deepEqual((await repo.listEventsAfter(branch.id, 1, 0)).map(e => e.eventType), ["tool_end"]);
  assert.equal((await chat.listWorkspaceResults(branch.id)).length, 1);
  assert.equal((await chat.listMessages(7)).length, 5);
});

test("legacy rewind never removes a durable action or its history", async t => {
  const { db, chat } = history(t);
  db.raw.exec(`INSERT INTO agent_tool_invocation (conversation_id,run_version,invocation_id,tool_name,arguments_json,status)
    VALUES(7,2,'published','publish_post','{}','SUCCEEDED')`);
  const before = await chat.listMessages(7);
  assert.equal(await chat.rewind(42, 7, 30), "conflict");
  assert.deepEqual(await chat.listMessages(7), before);
  assert.equal(db.raw.prepare('SELECT status FROM agent_tool_invocation').get()?.status, 'SUCCEEDED');
});

test("a concurrent turn invalidates every rewind write, even if it already completed", async t => {
  const { db, chat, repo } = history(t);
  const batch = db.batch.bind(db);
  db.batch = async statements => {
    db.batch = batch;
    const v = await repo.claimTurn(42, 7, "concurrent", []);
    await repo.finishTurn(42, 7, v!, "new answer");
    return batch(statements);
  };
  assert.equal(await chat.rewind(42, 7, 30), "conflict");
  assert.equal((await chat.listMessages(7)).at(-1)?.content, 'new answer');
  assert.equal(db.raw.prepare('SELECT COUNT(*) n FROM agent_conversation').get()?.n, 1);
});

test("a legacy text edit keeps a private retrievable snapshot even if resubmission fails", async t => {
  const { db, chat } = history(t);
  assert.equal(await chat.rewind(42, 7, 30), "ok");
  const archive = db.raw.prepare('SELECT id, share_token FROM agent_conversation WHERE fork_source_id=7').get();
  assert.ok(archive);
  assert.equal(archive.share_token, null);
  assert.equal((await chat.listMessages(Number(archive.id))).at(-1)?.content, 'keep this');
  assert.equal((await chat.listMessages(7)).length, 3);
});

test("edit replaces the tail atomically in place, retaining earlier events and action receipts", async t => {
  const { db, chat, repo } = history(t);
  db.raw.exec(`INSERT INTO agent_tool_invocation (conversation_id,run_version,invocation_id,tool_name,arguments_json,status)
    VALUES(7,2,'published','publish_post','{}','SUCCEEDED')`);
  const options = { editMessageId: 30, expectedVersion: 2, clientTurnId: 'edit-123456789012345' };
  for (const invalid of [{editMessageId:15}, {expectedVersion:1}, {editMessageId:999}]) {
    assert.equal(await repo.claimTurn(42,7,'bad',[],{...options,...invalid}), null);
    assert.equal((await chat.listMessages(7)).length,5);
  }
  assert.equal(await repo.claimTurn(42,7,'replacement',[],options),3);
  assert.deepEqual((await chat.listMessages(7)).map(m=>m.content).slice(3),['replacement']);
  assert.equal((await repo.listEventsAfter(7,2,0)).length,0);
  assert.equal((await repo.listEventsAfter(7,1,0)).length,1);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM agent_tool_invocation').get()?.n,1);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM agent_conversation').get()?.n,1);
});
