import assert from "node:assert/strict";
import test from "node:test";
import { AgentToolApprovalService } from "../.test-build/services/agent-tool-approval-service.js";

/**
 * A decided approval whose invocation is still RUNNING, plus the lease bookkeeping the
 * consumer relies on. `lease` models the single executor slot.
 */
function harness({ toolName = "publish_post", argumentsJson, summaryJson = "{}", runs = null } = {}) {
  const state = { completed: [], failed: [], finished: [], syncs: [], leases: 0, released: 0 };
  const approval = {
    id: 11, userId: 42, conversationId: 7, runVersion: 3, invocationId: "inv-1",
    toolName, requestFingerprint: "fp", summaryJson,
    status: "APPROVED", decisionReason: null, decidedAt: "2026-10-10T00:00:00.000Z",
    createdAt: "2026-10-10T00:00:00.000Z", updatedAt: "2026-10-10T00:00:00.000Z",
  };
  let leaseTaken = false;
  const repository = {
    async createPendingApproval() { return null; },
    async listApprovals() { return [approval]; },
    async decideApproval(userId, conversationId, approvalId, approved) {
      if (userId !== 42 || conversationId !== 7 || approvalId !== 11) return { kind: "not_found" };
      approval.status = approved ? "APPROVED" : "REJECTED";
      return { kind: "decided", approval, argumentsJson };
    },
    async completeInvocation(...args) { state.completed.push(args); return 54; },
    async failInvocation(...args) { state.failed.push(args); return 55; },
    async findApprovedExecution(userId, conversationId, approvalId) {
      if (userId !== 42 || conversationId !== 7 || approvalId !== 11) return null;
      return { approval, argumentsJson };
    },
    async claimApprovedExecution() {
      state.leases += 1;
      if (leaseTaken) return false;
      leaseTaken = true;
      return true;
    },
    async releaseApprovedExecution() { state.released += 1; leaseTaken = false; },
  };
  const turns = { async finishTurn(...args) { state.finished.push(args); } };
  const publication = {
    async findSucceeded() { return null; },
    async sync(...args) { state.syncs.push(args); return { url: "https://blog.example/draft/1" }; },
  };
  return {
    service: new AgentToolApprovalService(repository, turns, publication, null, null, null, runs),
    state, approval, publication,
  };
}

const PUBLISH_ARGS = JSON.stringify({ postId: 77, platform: "csdn" });

test("an approved publication is handed to the queue instead of running in the request", async () => {
  const sent = [];
  const background = [];
  const { service, state } = harness({
    argumentsJson: PUBLISH_ARGS,
    runs: { mode: "queue", async enqueue(message) { sent.push(message); return true; } },
  });

  await service.decide(42, 7, 11, true, null, null, null, (work) => background.push(work));

  assert.deepEqual(sent, [{ kind: "approval", userId: 42, conversationId: 7, approvalId: 11 }]);
  assert.equal(state.syncs.length, 0, "the request must not publish when the queue owns the work");
  assert.equal(state.completed.length, 0);
  assert.equal(background.length, 0, "nothing may also be scheduled in waitUntil");
});

test("a failed enqueue still executes the approved publication so it is not lost", async () => {
  const { service, state } = harness({
    argumentsJson: PUBLISH_ARGS,
    runs: { mode: "queue", async enqueue() { throw new Error("queue unavailable"); } },
  });

  await service.decide(42, 7, 11, true, null, null, null, (work) => work);

  assert.equal(state.syncs.length, 1, "the publication must still run when the queue refuses the message");
});

test("the consumer resumes a decided approval once and ignores a redelivery", async () => {
  const { service, state } = harness({ argumentsJson: PUBLISH_ARGS });

  await service.executeApprovedDecision(42, 7, 11);
  await service.executeApprovedDecision(42, 7, 11);

  assert.equal(state.syncs.length, 1, "a redelivered message must not publish twice");
  assert.equal(state.completed.length, 1);
  assert.equal(state.finished.length, 1);
  assert.equal(state.leases, 2);
});

test("the consumer refuses work that needs a browser-supplied result", async () => {
  for (const [toolName, args] of [
    ["get_user_location", JSON.stringify({ when: "today" })],
    ["publish_post", JSON.stringify({ postId: 77, platform: "zhihu" })],
  ]) {
    const { service, state } = harness({ toolName, argumentsJson: args });
    await service.executeApprovedDecision(42, 7, 11);

    assert.equal(state.syncs.length, 0, `${toolName} must not run without its browser input`);
    assert.equal(state.failed.length, 1, `${toolName} must be closed as failed instead of left running`);
    assert.equal(state.finished.length, 1);
  }
});

test("a publication failure is terminal so the queue never retries a publish", async () => {
  const { service, state, publication } = harness({ argumentsJson: PUBLISH_ARGS });
  let attempts = 0;
  publication.sync = async () => { attempts += 1; throw new Error("platform rejected the draft"); };

  await assert.doesNotReject(() => service.executeApprovedDecision(42, 7, 11));
  assert.equal(attempts, 1, "a failed publish must not be retried");
  assert.equal(state.failed.length, 1);
  assert.match(state.failed[0][4], /无法确认/, "an unconfirmed publish must not be reported as retryable");
  assert.equal(state.finished.length, 1);
});
