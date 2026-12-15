/** Guards for the turn state machine in d1-agent-run-mapper.ts. */
import test from "node:test";
import assert from "node:assert/strict";
import { D1AgentRunMapper } from "../src/mappers/d1-agent-run-mapper.js";
import { APPROVAL_STALE_MS } from "../src/mappers/recover-stale-image-run.js";
import { TestD1 } from "./support/d1.js";

async function setup() {
  const db = new TestD1();
  const mapper = new D1AgentRunMapper(db as any);
  const conv = await db.prepare("INSERT INTO agent_conversation(user_id,title,status) VALUES (1,'t','ready') RETURNING id").first<{ id: number }>();
  return { db, mapper, id: conv!.id };
}

test("claimTurn is exclusive: a second claim while running is rejected", async () => {
  const { mapper, id } = await setup();
  assert.ok(await mapper.claimTurn(1, id, "a", []));
  assert.equal(await mapper.claimTurn(1, id, "b", []), null);
});

test("claimTurn refuses another user's conversation", async () => {
  const { mapper, id } = await setup();
  assert.equal(await mapper.claimTurn(2, id, "x", []), null);
});

test("runVersion increments per turn", async () => {
  const { mapper, id } = await setup();
  const v1 = (await mapper.claimTurn(1, id, "a", []))!;
  await mapper.finishTurn(1, id, v1, "A");
  const v2 = (await mapper.claimTurn(1, id, "b", []))!;
  assert.equal(v2, v1 + 1);
});

test("cancelled turn can no longer append events or finish", async () => {
  const { mapper, id } = await setup();
  const v = (await mapper.claimTurn(1, id, "a", []))!;
  await mapper.cancelTurn(1, id, v);
  await assert.rejects(() => mapper.appendEvent(id, v, "answer_delta", "x"), (e: any) => e.name === "AbortError");
  await assert.rejects(() => mapper.finishTurn(1, id, v, "late answer"));
  assert.equal(await mapper.isCancellationRequested(1, id, v), true);
});

test("a delayed stop for an old runVersion does not cancel the new turn", async () => {
  const { mapper, id } = await setup();
  const v1 = (await mapper.claimTurn(1, id, "a", []))!;
  await mapper.finishTurn(1, id, v1, "A");
  const v2 = (await mapper.claimTurn(1, id, "b", []))!;
  await mapper.cancelTurn(1, id, v1);
  assert.equal(await mapper.isCancellationRequested(1, id, v2), false);
});

test("a late worker cannot write an error for a finished run", async () => {
  const { mapper, id } = await setup();
  const v = (await mapper.claimTurn(1, id, "a", []))!;
  await mapper.finishTurn(1, id, v, "A");
  assert.equal(await mapper.failTurn(1, id, v, "boom"), 0);
});

test("finishTurn publishes answer + complete event atomically", async () => {
  const { db, mapper, id } = await setup();
  const v = (await mapper.claimTurn(1, id, "a", []))!;
  const { completeEventId } = await mapper.finishTurn(1, id, v, "final");
  assert.ok(completeEventId > 0);
  const answer = await db.prepare("SELECT content FROM agent_message WHERE conversation_id=? AND kind='answer'").bind(id).first<{ content: string }>();
  assert.equal(answer!.content, "final");
});

test("awaiting_approval blocks accidental race claims, allows explicit cancelTurn, and auto-expires after TTL", async () => {
  const { db, mapper, id } = await setup();
  await db.prepare("UPDATE agent_conversation SET status='awaiting_approval' WHERE id=?").bind(id).run();
  assert.equal(await mapper.claimTurn(1, id, "new message", []), null);

  const cancelled = await mapper.cancelTurn(1, id);
  assert.equal(cancelled!.status, "ready");
  assert.ok(await mapper.claimTurn(1, id, "after cancel", []));

  const expiredIso = new Date(Date.now() - APPROVAL_STALE_MS - 60_000).toISOString();
  await db.prepare("UPDATE agent_conversation SET status='awaiting_approval', updated_at=? WHERE id=?").bind(expiredIso, id).run();
  const recovered = await mapper.findOwnedConversation(1, id);
  assert.equal(recovered!.status, "ready");
});
