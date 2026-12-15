/** Execution pipeline (agent-tool-runtime.ts) & dispatcher safety boundaries. */
import test from "node:test";
import assert from "node:assert/strict";
import { AgentToolExecutionPipeline, AgentToolExecutionError, type AgentTool } from "../src/services/agent-tool-runtime.js";
import { AgentToolDispatcher } from "../src/services/agent-tool-dispatcher.js";
import { characterization } from "./support/helpers.js";

const ctx: any = { userId: 1, conversationId: 1, runVersion: 1, invocationId: "i", idempotencyKey: "i", signal: new AbortController().signal };

function tool(
  name: string,
  opts: { readOnly?: boolean; parameters?: unknown; approvalPolicy?: "none" | "session" | "always"; timeoutMs?: number; onRun?: () => void | Promise<void> } = {},
): AgentTool {
  return {
    definition: () => ({
      name,
      description: name,
      parameters: opts.parameters ?? {},
      readOnly: opts.readOnly,
      approvalPolicy: opts.approvalPolicy,
      timeoutMs: opts.timeoutMs,
    } as any),
    async execute() { await opts.onRun?.(); return { ok: true, data: name }; },
  };
}
const pipe = (tools: AgentTool[], hooks = {}) => new AgentToolExecutionPipeline(new Map(tools.map((t) => [t.definition().name, t])), hooks);

test("unknown tool is rejected", async () => {
  await assert.rejects(() => pipe([]).execute({ name: "nope", arguments: {} }, ctx), (e: any) => e.code === "UNKNOWN_TOOL");
});

test("arguments must be a JSON object", async () => {
  const p = pipe([tool("t")]);
  for (const bad of [null, "str", 5, [1, 2]]) {
    await assert.rejects(() => p.execute({ name: "t", arguments: bad }, ctx), (e: any) => e.code === "INVALID_ARGUMENTS");
  }
});

test("requiresApproval hook blocks execution", async () => {
  let ran = false;
  const p = pipe([tool("w", { onRun: () => { ran = true; } })], { requiresApproval: () => true });
  await assert.rejects(() => p.execute({ name: "w", arguments: {} }, ctx), (e: any) => e.code === "APPROVAL_REQUIRED");
  assert.equal(ran, false);
});

test("a batch that contains one approval-required call executes NOTHING", async () => {
  const ran: string[] = [];
  const p = pipe([tool("a", { onRun: () => ran.push("a") }), tool("b", { onRun: () => ran.push("b") })],
    { requiresApproval: (t: AgentTool) => t.definition().name === "b" });
  await assert.rejects(() => p.executeBatch([{ name: "a", arguments: {} }, { name: "b", arguments: {} }], ctx));
  assert.deepEqual(ran, []);
});

test("mixed read/write batch runs serially in order", async () => {
  const order: string[] = [];
  const p = pipe([tool("r", { readOnly: true, onRun: () => order.push("r") }), tool("w", { onRun: () => order.push("w") })]);
  await p.executeBatch([{ name: "w", arguments: {} }, { name: "r", arguments: {} }], ctx);
  assert.deepEqual(order, ["w", "r"]);
});

test("invalid tool results are rejected", async () => {
  const bad: AgentTool = { definition: () => ({ name: "bad", description: "", parameters: {} } as any), execute: async () => ({}) as any };
  await assert.rejects(() => pipe([bad]).execute({ name: "bad", arguments: {} }, ctx), (e: any) => e.code === "INVALID_RESULT");
});

characterization("P1-default-allow", "raw pipeline without defaultDenyWrites allows approved-execution callers, while defaultDenyWrites blocks undeclared writes", async () => {
  let ran = false;
  await pipe([tool("approved_write", { onRun: () => { ran = true; } })]).execute({ name: "approved_write", arguments: {} }, ctx);
  assert.equal(ran, true);

  let blockedRan = false;
  const strictPipe = pipe([tool("dangerous_write", { onRun: () => { blockedRan = true; } })], { defaultDenyWrites: true });
  await assert.rejects(() => strictPipe.execute({ name: "dangerous_write", arguments: {} }, ctx), (e: any) => e.code === "APPROVAL_REQUIRED");
  assert.equal(blockedRan, false);
});

test("dispatcher mounts content approval guard so approval-required mutations cannot execute directly", async () => {
  let ran = false;
  const dispatcher = new AgentToolDispatcher(new Map([["send_email", tool("send_email", { onRun: () => { ran = true; } })]]));
  await assert.rejects(
    () => dispatcher.executePipeline({ name: "send_email", arguments: { recipientEmail: "a@b.com", subject: "s", message: "m" } }, ctx),
    (e: any) => e.code === "APPROVAL_REQUIRED",
  );
  assert.equal(ran, false);
});

test("arguments are validated against the tool's JSON schema before execution", async () => {
  let ran = false;
  const schema = { type: "object", properties: { n: { type: "integer", maximum: 5 } }, required: ["n"], additionalProperties: false };
  const p = pipe([tool("typed", { parameters: schema, onRun: () => { ran = true; } })]);
  await assert.rejects(() => p.execute({ name: "typed", arguments: { n: "not-a-number", extra: 1 } }, ctx), (e: any) => e instanceof AgentToolExecutionError && e.code === "INVALID_ARGUMENTS");
  await assert.rejects(() => p.execute({ name: "typed", arguments: { n: 6 } }, ctx), (e: any) => e instanceof AgentToolExecutionError && e.code === "INVALID_ARGUMENTS");
  await assert.rejects(() => p.execute({ name: "typed", arguments: { n: 3, extra: 1 } }, ctx), (e: any) => e instanceof AgentToolExecutionError && e.code === "INVALID_ARGUMENTS");
  assert.equal(ran, false);
  await p.execute({ name: "typed", arguments: { n: 5 } }, ctx);
  assert.equal(ran, true);
});

test("hung tool execution fails with TOOL_TIMEOUT", async () => {
  const hung = tool("hung", {
    timeoutMs: 25,
    onRun: () => new Promise((resolve) => setTimeout(resolve, 200)),
  });
  await assert.rejects(
    () => pipe([hung]).execute({ name: "hung", arguments: {} }, ctx),
    (e: any) => e instanceof AgentToolExecutionError && e.code === "TOOL_TIMEOUT",
  );
});
