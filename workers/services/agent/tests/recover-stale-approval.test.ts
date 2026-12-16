import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { APPROVAL_STALE_MS, recoverStaleImageRun } from "../src/mappers/recover-stale-image-run.js";
import { TestD1 } from "./support/d1.js";

function fullMigrationSchema(): string {
  const dir = new URL("../migrations/", import.meta.url);
  return readdirSync(dir).filter((name) => name.endsWith(".sql")).sort()
    .map((name) => readFileSync(new URL(name, dir), "utf8")).join("\n");
}

function seedWaitingApproval(db: TestD1, updatedAt: string) {
  db.raw.prepare(`INSERT INTO agent_conversation (id, user_id, title, status, run_version, updated_at)
    VALUES (320, 1, 'stuck', 'awaiting_approval', 18, ?)`).run(updatedAt);
  db.raw.prepare(`INSERT INTO agent_tool_invocation (conversation_id, run_version, invocation_id, tool_name, arguments_json, status)
    VALUES (320, 18, 'inv-1', 'publish_post', '{"postId":146,"platform":"wechat_mp"}', 'WAITING_APPROVAL')`).run();
  db.raw.prepare(`INSERT INTO agent_approval (user_id, conversation_id, run_version, invocation_id, tool_name, request_fingerprint, summary_json, status)
    VALUES (1, 320, 18, 'inv-1', 'publish_post', 'fp', '{}', 'PENDING')`).run();
  db.raw.prepare(`INSERT INTO agent_message (conversation_id, run_version, role, kind, tool_name, invocation_id, content)
    VALUES (320, 18, 'assistant', 'tool_call', 'publish_post', 'inv-1', '{"tool":"publish_post","args":{"postId":146}}')`).run();
}

const row = (db: TestD1) => db.raw.prepare(`SELECT id, user_id AS userId, title, status, error_message AS errorMessage,
  run_version AS runVersion, cancel_requested AS cancelRequested, updated_at AS updatedAt, run_started_at AS runStartedAt
  FROM agent_conversation WHERE id = 320`).get() as any;

test("an expired publish approval closes the transcript with a tool_result instead of leaving a running tool_call", async (t) => {
  const db = new TestD1(fullMigrationSchema());
  t.after(() => db.raw.close());
  const now = Date.now();
  seedWaitingApproval(db, new Date(now - APPROVAL_STALE_MS - 60_000).toISOString());

  assert.equal(await recoverStaleImageRun(db as any, row(db) as any, now), true);
  assert.equal(row(db).status, "ready");
  const results = db.raw.prepare(`SELECT tool_name, invocation_id, content FROM agent_message
    WHERE conversation_id = 320 AND kind = 'tool_result'`).all() as any[];
  assert.equal(results.length, 1);
  assert.equal(results[0].invocation_id, "inv-1");
  const payload = JSON.parse(results[0].content);
  assert.deepEqual(payload, { tool: "publish_post", ok: false, error: "审批已超时失效", approvalExpired: true });
  assert.equal((db.raw.prepare("SELECT status FROM agent_approval WHERE id = 1").get() as any).status, "REJECTED");

  // A second pass must not add another result or flip anything back.
  assert.equal(await recoverStaleImageRun(db as any, row(db) as any, now), false);
  assert.equal((db.raw.prepare(`SELECT COUNT(*) n FROM agent_message WHERE kind = 'tool_result'`).get() as any).n, 1);
});

test("a fresh pending approval is left alone", async (t) => {
  const db = new TestD1(fullMigrationSchema());
  t.after(() => db.raw.close());
  const now = Date.now();
  seedWaitingApproval(db, new Date(now - 60_000).toISOString());

  assert.equal(await recoverStaleImageRun(db as any, row(db) as any, now), false);
  assert.equal(row(db).status, "awaiting_approval");
  assert.equal((db.raw.prepare(`SELECT COUNT(*) n FROM agent_message WHERE kind = 'tool_result'`).get() as any).n, 0);
});
