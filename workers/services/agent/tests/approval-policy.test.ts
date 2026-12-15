/** Approval policy + validation of content mutations + series snapshot integrity. */
import test from "node:test";
import assert from "node:assert/strict";
import { AgentContentToolsService, AgentContentToolsError } from "../src/services/agent-content-tools-service.js";
import { AgentToolApprovalService } from "../src/services/agent-tool-approval-service.js";

const needs = AgentContentToolsService.needsApproval;
const validate = AgentContentToolsService.validateMutationArguments;
const explodingPort: any = new Proxy({}, { get: () => () => { throw new Error("content port must not be reached"); } });

test("approval is required for every external side-effect tool", () => {
  for (const tool of ["schedule_plan", "email_reminder", "send_email", "activate_plan_series", "retry_plan_series"]) {
    assert.equal(needs(tool, {}), true, tool);
  }
});

test("update_plan CANCEL/DELETE need approval in any case/spelling", () => {
  for (const action of ["CANCEL", "CANCELLED", "DELETE", "delete", " Cancel "]) {
    assert.equal(needs("update_plan", { action }), true, action);
  }
});

test("update_email_reminder DELETE needs approval; PAUSE does not", () => {
  assert.equal(needs("update_email_reminder", { action: "DELETE" }), true);
  assert.equal(needs("update_email_reminder", { action: "PAUSE" }), false);
});

test("read-only and draft tools do not need approval", () => {
  for (const tool of ["query_posts", "query_plans", "create_blog_draft", "create_plan_series"]) assert.equal(needs(tool, {}), false, tool);
});

test("service refuses to run an approval-required tool without the approved flag (second line of defence)", async () => {
  const svc = new AgentContentToolsService(explodingPort);
  const args = { recipientEmail: "a@b.com", subject: "s", message: "m" };
  await assert.rejects(() => svc.execute(1, "send_email", args), (e: any) => e instanceof AgentContentToolsError && e.status === 409);
});

test("approved send_email requires an idempotency key", async () => {
  const svc = new AgentContentToolsService(explodingPort);
  await assert.rejects(
    () => svc.executeApprovedMutation(1, "send_email", { recipientEmail: "a@b.com", subject: "s", message: "m" }, ""),
    (e: any) => e.status === 400,
  );
});

test("mutation arguments with unknown fields are rejected", () => {
  assert.throws(() => validate("send_email", { recipientEmail: "a@b.com", subject: "s", message: "m", bcc: "x@y.com" }), /不支持的字段/);
});

test("send_email validation: bad address, header injection in subject, oversize body", () => {
  const base = { recipientEmail: "a@b.com", subject: "s", message: "m" };
  assert.throws(() => validate("send_email", { ...base, recipientEmail: "not-an-email" }));
  assert.throws(() => validate("send_email", { ...base, subject: "hi\r\nBcc: evil@x.com" }));
  assert.throws(() => validate("send_email", { ...base, message: "x".repeat(10_001) }));
  assert.doesNotThrow(() => validate("send_email", base));
});

test("blog draft rejects placeholder / empty content", () => {
  assert.throws(() => validate("create_blog_draft", { title: "t", content: "   " }));
  assert.throws(() => validate("create_blog_draft", { content: "body" }));
});

test("create_plan_series enforces 1-30 days and date format", () => {
  assert.throws(() => validate("create_plan_series", { topic: "x", days: 31 }));
  assert.throws(() => validate("create_plan_series", { topic: "x", days: 3, startDate: "2026/12/01" }));
  assert.doesNotThrow(() => validate("create_plan_series", { topic: "x", days: 3, startDate: "2026-12-01" }));
});

test("update_plan EDIT that turns on external sync (syncCsdn/syncJuejin) requires approval", () => {
  assert.equal(needs("update_plan", { planId: 1, action: "EDIT", syncCsdn: true }), true);
  assert.equal(needs("update_plan", { planId: 1, action: "EDIT", syncJuejin: true }), true);
  assert.equal(needs("update_plan", { planId: 1, action: "EDIT", syncCsdn: false }), false);
});

test("update_plan RESUME (re-enables automatic publishing) requires approval", () => {
  assert.equal(needs("update_plan", { planId: 1, action: "RESUME" }), true);
});

test("update_plan rejects unknown action values", () => {
  assert.throws(() => validate("update_plan", { planId: 1, action: "FOO" }));
});

test("schedule_plan rejects impossible trigger times", () => {
  assert.throws(() => validate("schedule_plan", { topic: "x", triggerTime: "25:99" }));
});

test("email_reminder rejects unknown frequency", () => {
  assert.throws(() => validate("email_reminder", { recipientEmail: "a@b.com", subject: "s", message: "m", frequency: "HOURLY" }));
});

test("activate_plan_series binds series content snapshot and aborts if modified before approval", async () => {
  let currentSeries = {
    id: 9,
    title: "Rust 入门系列",
    topic: "Rust",
    days: 2,
    topics: ["第1天：所有权", "第2天：借用"],
    startDate: "2026-12-05",
    triggerTime: "09:00",
    timezone: "Asia/Shanghai",
    platforms: ["local"],
    publishMode: "DRAFT",
    aiOption: "PRACTICAL",
  };
  let activated = false;
  const contentTools = new AgentContentToolsService({
    queryPlanSeries: async () => ({ data: { ok: true, total: 1, series: [currentSeries] }, answer: "ok" }),
    activatePlanSeries: async () => { activated = true; return { data: { ok: true }, answer: "已启用" }; },
  } as any);

  let pending: any = null;
  const failed: any[] = [];
  const finished: any[] = [];
  const repo: any = {
    createPendingApproval: async (input: any) => {
      pending = { id: 1, ...input, status: "PENDING", decisionReason: null, decidedAt: null, createdAt: "", updatedAt: "" };
      return { approval: pending, eventId: 10 };
    },
    listApprovals: async () => [pending],
    decideApproval: async () => {
      pending.status = "APPROVED";
      return { kind: "decided", approval: pending, argumentsJson: pending.argumentsJson, eventId: 11 };
    },
    completeInvocation: async () => 12,
    failInvocation: async (...args: any[]) => { failed.push(args); return 13; },
  };
  const approvalSvc = new AgentToolApprovalService(
    repo,
    { finishTurn: async (...args: any[]) => { finished.push(args); return { completeEventId: 14 }; } } as any,
    {} as any,
    undefined,
    contentTools,
  );

  const req = await approvalSvc.requestContentMutation(1, 7, 2, "activate_plan_series", { seriesId: 9 });
  assert.ok((req.approval.summary as any).seriesSnapshot, "approval summary must carry seriesSnapshot");

  // Mutate the series after the user saw the approval card (TOCTOU attack / accidental edit).
  currentSeries = { ...currentSeries, platforms: ["local", "csdn"], publishMode: "AUTO" };
  await approvalSvc.decide(1, 7, 1, true, null);

  assert.equal(activated, false, "activatePlanSeries must NOT execute when series content changed after snapshot");
  assert.equal(failed.length, 1);
  assert.match(finished[0][3], /已被修改/);
});
