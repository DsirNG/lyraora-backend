import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { enqueueTurnWithRetry } from "../src/controllers/agent-run-controller.js";
import { runAgentRunBatch } from "../src/agent-run-queue.js";
import { D1AdminConversationMapper } from "../src/mappers/d1-admin-conversation-mapper.js";
import { AdminConversationService } from "../src/services/admin-conversation-service.js";
import { AgentAttachmentService } from "../src/services/agent-attachment-service.js";
import { AgentCodeSandboxService } from "../src/services/agent-code-sandbox-service.js";
import { CODE_SANDBOX_TOOLS } from "../src/services/agent-code-sandbox-tool-adapters.js";
import { routingContext } from "../src/services/agent-context-manager.js";
import { AgentRunService } from "../src/services/agent-run-service.js";
import { hasPastedTableData, routes } from "../src/services/agent-tool-catalog.js";
import { ARTIFACT_TOOLS, DOCUMENT_TOOLS, HISTORY_TOOL, MEMORY_TOOLS, PLAN_TASKS_TOOLS } from "../src/services/agent-tool-definitions.js";
import { AgentToolRouter, requestedDocumentFormats } from "../src/services/agent-tool-router.js";
import { needsBackgroundTurn } from "../src/services/agent-turn-transport.js";
import { turnFixture } from "./support/turn-fixture.js";

const ALL_DOC_TOOLS = [
  HISTORY_TOOL,
  ...MEMORY_TOOLS,
  ...DOCUMENT_TOOLS,
  ...ARTIFACT_TOOLS,
  ...CODE_SANDBOX_TOOLS,
  ...PLAN_TASKS_TOOLS,
];

function buildPasted46RowTable(): string {
  const rows = ["| 编号 | 部门 | 负责人 | 金额 | 状态 |", "| --- | --- | --- | --- | --- |"];
  for (let i = 1; i <= 46; i++) {
    // Rows 12 and 29 are unnumbered (included within the 46 valid records); rows 18 and 35 carry anomalies/missing fields.
    const seq = i === 12 || i === 29 ? "" : `REC-${String(i).padStart(3, "0")}`;
    const dept = i % 2 === 0 ? "供应链" : "财务部";
    const owner = i === 18 ? "" : `员工${i}`;
    const amount = i === 35 ? "-99999" : String(1000 + i * 25);
    const status = i === 18 ? "异常待核" : "正常";
    rows.push(`| ${seq} | ${dept} | ${owner} | ${amount} | ${status} |`);
  }
  return rows.join("\n");
}

test("unified document routing activates run_python for Excel/CSV/pasted tables without false positives on prose", async () => {
  for (const prompt of ["生成excel", "生成 Excel", "导出 CSV", "帮我整理成工作簿", "export spreadsheet"]) {
    assert.equal(routes.document.test(prompt), true, `routes.document should match: ${prompt}`);
    assert.equal(needsBackgroundTurn({ content: prompt, attachments: [] }), true, `background transport should match: ${prompt}`);
    const router = new AgentToolRouter(ALL_DOC_TOOLS, prompt);
    const visible = router.visible().map((t) => t.name);
    assert.ok(visible.includes("run_python"), `run_python should be visible on turn start for: ${prompt}`);
  }

  const pastedTurn1 = `${buildPasted46RowTable()}\n\n帮我优化`;
  assert.equal(hasPastedTableData(pastedTurn1), true);
  assert.equal(needsBackgroundTurn({ content: pastedTurn1, attachments: [] }), true);
  const turn1Router = new AgentToolRouter(ALL_DOC_TOOLS, pastedTurn1);
  assert.ok(turn1Router.visible().some((t) => t.name === "run_python"));

  // TSV pasted directly from Excel cells (no pipes, no 'excel' keyword).
  const tsvPaste = "编号\t项目\t金额\n01\t采购\t1200\n02\t差旅\t860\n\t办公\t450\n帮我优化";
  assert.equal(hasPastedTableData(tsvPaste), true);

  // Ordinary multi-paragraph Chinese prose with multiple commas must NOT false-positive as a pasted table.
  const prose = [
    "今天天气不错，阳光明媚，微风拂面，非常适合出去散步。",
    "在日常写作中，结构清晰，语言简练，逻辑严密，往往比堆砌辞藻更重要。",
    "如果你有具体主题，比如技术分享，读书笔记，或者产品复盘，可以随时告诉我。",
    "我们可以先确定受众，再梳理提纲，最后打磨细节，一步步完成。",
  ].join("\n");
  assert.equal(hasPastedTableData(prose), false);

  // Turn 2 short follow-up keeps document routing active when Turn 1 had a pasted table in conversation messages.
  const history = [
    { role: "user", content: pastedTurn1 },
    { role: "assistant", content: "已识别 46 条记录。" },
    { role: "user", content: "导出给我" },
  ];
  const ctx = await routingContext({
    latestUserText: "导出给我",
    history,
    messages: history.map((m) => ({ ...m })),
    modeling: false,
    detailed: false,
    confirmedModel: false,
    pictureSync: false,
    series: false,
    followUp: false,
    portraitRequest: false,
    hasUploadedImage: false,
    blogAuthorized: false,
    permitted: ALL_DOC_TOOLS,
    loadModel: () => undefined,
  });
  const turn2Router = new AgentToolRouter(ctx.authorizedTools, ctx.routingText);
  assert.ok(turn2Router.visible().some((t) => t.name === "run_python"));
});

test("format-aware discover() checks actual tool output formats and never recommends generate_document for xlsx", () => {
  assert.deepEqual(requestedDocumentFormats("生成 Excel 文件"), ["xlsx"]);
  assert.deepEqual(requestedDocumentFormats("导出 CSV"), ["csv"]);

  // If generate_document failed on an Excel request, only run_python can produce .xlsx.
  const routerForExcel = new AgentToolRouter(ALL_DOC_TOOLS, "生成 Excel");
  assert.deepEqual(
    routerForExcel.discover("generate_document", "生成 Excel", (name) => name === "generate_document"),
    ["run_python"],
  );

  // If run_python itself is blocked on a strict .xlsx request, neither generate_document (docx/pdf) nor emit_artifact supports .xlsx.
  const blockedPythonExcel = new AgentToolRouter(ALL_DOC_TOOLS, "生成 Excel (.xlsx)");
  assert.deepEqual(
    blockedPythonExcel.discover("run_python", "生成 Excel (.xlsx)", (name) => name === "run_python"),
    [],
  );

  // On a CSV request, emit_artifact supports csv while generate_document does not.
  const blockedPythonCsv = new AgentToolRouter(ALL_DOC_TOOLS, "导出 CSV");
  assert.deepEqual(
    blockedPythonCsv.discover("run_python", "导出 CSV", (name) => name === "run_python"),
    ["emit_artifact"],
  );

  // On a PDF request, both generate_document and emit_artifact support pdf.
  const blockedPythonPdf = new AgentToolRouter(ALL_DOC_TOOLS, "导出 PDF");
  assert.deepEqual(
    blockedPythonPdf.discover("run_python", "导出 PDF", (name) => name === "run_python"),
    ["generate_document", "emit_artifact"],
  );
});

test("pasted table without attachments mounts owner-verified raw messages into run_python and blocks unverified non-zero exit outputs", async t => {
  const { db, repo } = turnFixture(t);
  // Seed another user's conversation to prove strict user + conversation isolation.
  db.raw.exec(`
    INSERT INTO agent_conversation (id, user_id, title, status, run_version) VALUES (99, 777, 'other user', 'ready', 1);
    INSERT INTO agent_message (conversation_id, run_version, role, kind, content) VALUES (99, 1, 'user', 'message', 'SECRET_OTHER_USER_TABLE');
  `);

  const blobs = new Map<string, Uint8Array>();
  let nextAttId = 1;
  const attachmentRows = new Map<number, Record<string, unknown>>();
  const attachments = new AgentAttachmentService({
    async create(input: Record<string, unknown>) {
      const row = { ...input, id: nextAttId++, createdAt: "2026-12-29T08:00:00.000Z" };
      attachmentRows.set(row.id, row);
      return row as any;
    },
    async findOwned(uid: number, id: number) {
      const row = attachmentRows.get(id);
      return row?.userId === uid ? (row as any) : null;
    },
    async findOwnedMany(uid: number, ids: number[]) {
      return ids.flatMap((id) => {
        const row = attachmentRows.get(id);
        return row?.userId === uid ? [row as any] : [];
      });
    },
  } as any, {
    async write(key: string, bytes: Uint8Array) { blobs.set(key, new Uint8Array(bytes)); },
    async delete(key: string) { blobs.delete(key); },
    async signedReadUrl(key: string) { return `https://oss.example/${key}`; },
    async read(key: string) { return blobs.get(key)!; },
  } as any);

  const mountedSnapshots: Array<Array<{ name: string; text: string }>> = [];
  let sandboxAttempt = 0;
  const sandboxService = new AgentCodeSandboxService(attachments, {
    configured: true,
    async info() {
      return { status: "ok", python: "3.12", isolation: "nsjail", packages: ["openpyxl"], fonts: { serif: true, sans: true } };
    },
    async execute(input) {
      sandboxAttempt += 1;
      mountedSnapshots.push((input.inputs ?? []).map((f) => ({
        name: f.name,
        text: new TextDecoder().decode(f.bytes),
      })));
      if (sandboxAttempt === 1) {
        // Simulate a script that wrote an unverified workbook before failing its re-open assertion.
        return {
          exitCode: 1,
          timedOut: false,
          durationMs: 35,
          mountedInputs: (input.inputs ?? []).map((f) => f.name),
          stdout: "rows_parsed=44\n",
          stderr: "AssertionError: expected 46 valid records (including 2 unnumbered), got 44\n",
          inspectImages: [],
          outputFiles: [{
            name: "broken.xlsx",
            contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            size: 12,
            bytes: new TextEncoder().encode("BROKEN_BYTES"),
          }],
        };
      }
      return {
        exitCode: 0,
        timedOut: false,
        durationMs: 48,
        mountedInputs: (input.inputs ?? []).map((f) => f.name),
        stdout: "verified: sheets=['明细','汇总'] valid_rows=46 unnumbered_fixed=2 anomalies_flagged=2\n",
        stderr: "",
        inspectImages: [],
        outputFiles: [{
          name: "优化后明细_46条核验版.xlsx",
          contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          size: 16,
          bytes: new TextEncoder().encode("VALID_XLSX_BYTES"),
        }],
      };
    },
  });

  const gateway = {
    async candidates() {
      return {
        managed: true,
        endpoints: [{ providerId: 1, baseUrl: "https://models.example/v1", apiKey: "k", model: "gpt-test", apiStyle: "RESPONSES" as const }],
      };
    },
  };
  const billing = { async ensureAvailable() { return true; }, async chargeTokens() {} };
  const service = new AgentRunService(
    repo, gateway, billing, undefined, undefined, undefined, attachments,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, sandboxService,
  );

  const pastedTurn1 = `${buildPasted46RowTable()}\n\n帮我优化`;
  const v1 = (await repo.claimTurn(42, 7, pastedTurn1, []))!;
  await repo.finishTurn(42, 7, v1, "已识别 46 条有效记录（含 2 条漏编号与 2 项异常）。");

  // Turn 2: user only says "生成 Excel" with ZERO attachments.
  const v2 = (await repo.claimTurn(42, 7, "生成 Excel", []))!;
  let modelStep = 0;
  const seenToolLists: string[][] = [];
  t.mock.method(service as any, "callModel", async (_ep: unknown, _msgs: unknown, onDelta: (d: string) => Promise<void>, _sig: unknown, tools: Array<{ name: string }>) => {
    seenToolLists.push(tools.map((tool) => tool.name));
    modelStep += 1;
    if (modelStep === 1) {
      // run_python must ALREADY be visible on the very first LLM call without load_tools!
      assert.ok(tools.some((tool) => tool.name === "run_python"));
      return {
        model: "gpt-test",
        usage: { inputTokens: 800, outputTokens: 120, cachedTokens: 0 },
        toolCalls: [{
          callId: "call_py_1",
          name: "run_python",
          arguments: JSON.stringify({
            code: "import json, os, openpyxl # attempt 1 fails self-check",
            userMessageInputs: "recent",
            expectedOutputCount: 1,
            artifactTitle: "优化后明细_46条核验版.xlsx",
          }),
        }],
      };
    }
    if (modelStep === 2) {
      return {
        model: "gpt-test",
        usage: { inputTokens: 950, outputTokens: 130, cachedTokens: 600 },
        toolCalls: [{
          callId: "call_py_2",
          name: "run_python",
          arguments: JSON.stringify({
            code: "import json, os, openpyxl # attempt 2 passes 46-row re-open assert",
            userMessageInputs: "recent",
            expectedOutputCount: 1,
            artifactTitle: "优化后明细_46条核验版.xlsx",
          }),
        }],
      };
    }
    // Stream a 360-char final summary in chunks to verify live safe-gated continuation streaming!
    const chunks = [
      "已完成 Excel 生成并回读核验：共写入 46 条有效记录（已为原表第 12、29 条补齐连续编号），",
      "2 项异常记录（第 18 条负责人缺失已保留空白待补充、第 35 条负数金额 -99999 已在审核列标红提示），",
      "“汇总”工作表公式与 46 条明细核对一致，可直接从上方卡片下载使用。".padEnd(160, "。"),
    ];
    for (const chunk of chunks) await onDelta(chunk);
    return {
      model: "gpt-test",
      usage: { inputTokens: 1100, outputTokens: 90, cachedTokens: 800 },
      toolCalls: [],
    };
  });

  const emittedEvents: Array<{ eventType: string; data: any }> = [];
  const res = await service.executeTurn(42, 7, v2, (_id, eventType, data) => {
    emittedEvents.push({ eventType, data });
  });
  assert.equal(res.ok, true);

  // 1. Only 1 artifact card was ever saved/uploaded (the failed exitCode=1 broken.xlsx was blocked!).
  assert.equal(attachmentRows.size, 1);
  const artifactEvents = emittedEvents.filter((e) => e.eventType === "artifact");
  assert.equal(artifactEvents.length, 1);
  assert.equal(artifactEvents[0]!.data.files[0].path, "优化后明细_46条核验版.xlsx");

  // 2. Mounted raw messages contain Turn 1's full 46-row pasted table and NEVER leak another user's message.
  assert.equal(mountedSnapshots.length, 2);
  const firstMount = mountedSnapshots[0]!;
  assert.deepEqual(firstMount.map((f) => f.name), ["user_message_latest.txt", "user_messages.json"]);
  assert.equal(firstMount[0]!.text, "生成 Excel");
  const parsedMessages = JSON.parse(firstMount[1]!.text);
  assert.equal(parsedMessages.length, 2);
  assert.ok(parsedMessages[0].content.includes("REC-046"));
  assert.ok(!firstMount[1]!.text.includes("SECRET_OTHER_USER_TABLE"));
});

test("safe continuation streaming streams verified synthesis live while holding unverified prose before review", async t => {
  const { repo } = turnFixture(t);
  const gateway = {
    async candidates() {
      return {
        managed: true,
        endpoints: [{ providerId: 1, baseUrl: "https://models.example/v1", apiKey: "k", model: "gpt-test", apiStyle: "RESPONSES" as const }],
      };
    },
  };
  const billing = { async ensureAvailable() { return true; }, async chargeTokens() {} };

  // Case A: After a read-only tool with no pending deliverables/plan, long synthesis streams BEFORE callModel returns.
  const serviceA = new AgentRunService(repo, gateway, billing);
  const v1 = (await repo.claimTurn(42, 7, "查一下历史", []))!;
  let stepA = 0;
  let deltasDuringStream = 0;
  const eventsA: string[] = [];
  t.mock.method(serviceA as any, "callModel", async (_ep: unknown, _msgs: unknown, onDelta: (d: string) => Promise<void>) => {
    stepA += 1;
    if (stepA === 1) {
      return {
        model: "gpt-test",
        usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 0 },
        toolCalls: [{ callId: "c1", name: "recall_history", arguments: JSON.stringify({ query: "历史" }) }],
      };
    }
    await onDelta("甲".repeat(220));
    // Yield one tick so AgentAnswerStream's fire-and-forget checkpoint promise settles before stream end.
    await new Promise((resolve) => setTimeout(resolve, 10));
    deltasDuringStream = eventsA.filter((e) => e === "answer_delta").length;
    await onDelta("乙".repeat(120));
    return { model: "gpt-test", usage: { inputTokens: 120, outputTokens: 150, cachedTokens: 0 }, toolCalls: [] };
  });
  await serviceA.executeTurn(42, 7, v1, (_id, eventType) => { eventsA.push(eventType); });
  assert.ok(deltasDuringStream >= 1, "verified continuation must flush answer_delta during streaming rather than waiting for stream end");
  const savedA = (await repo.recentMessages(7)).find((m) => m.runVersion === v1 && m.role === "assistant");
  assert.equal(savedA?.content, "甲".repeat(220) + "乙".repeat(120));

  // Case B: When deliveryGoals are still pending, premature completion claims in continuation must NOT stream out early.
  const attachments = {
    async resolveOwned() { return []; },
    async upload() {
      return { id: 501, name: "out.xlsx", contentType: "application/octet-stream", size: 10, url: "https://oss.example/out.xlsx" };
    },
  } as any;
  const sandbox = new AgentCodeSandboxService(attachments, {
    configured: true,
    async info() { return { status: "ok", python: "3.12", isolation: "nsjail", packages: [], fonts: { serif: true, sans: true } }; },
    async execute() {
      return {
        exitCode: 0, timedOut: false, durationMs: 10, mountedInputs: [], stdout: "ok", stderr: "", inspectImages: [],
        outputFiles: [{ name: "out.xlsx", contentType: "application/octet-stream", size: 10, bytes: new Uint8Array([1, 2, 3]) }],
      };
    },
  });
  const planService = {
    async replace(_u: number, _c: number, _v: number, args: { items?: Array<{ title: string; status: string }> }) {
      const items = args.items ?? [];
      const unfinished = items.filter((i) => i.status === "PENDING" || i.status === "IN_PROGRESS").length;
      return { eventId: 1, result: { unfinished, items } };
    },
  } as any;
  const serviceB = new AgentRunService(
    repo, gateway, billing, undefined, undefined, undefined, attachments,
    undefined, undefined, planService, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, sandbox,
  );
  const v2 = (await repo.claimTurn(42, 7, "按步骤计划生成 Excel", []))!;
  let stepB = 0;
  let prematureDeltas = 0;
  const eventsB: Array<{ type: string; data: unknown }> = [];
  t.mock.method(serviceB as any, "callModel", async (_ep: unknown, _msgs: unknown, onDelta: (d: string) => Promise<void>) => {
    stepB += 1;
    if (stepB === 1) {
      return {
        model: "gpt-test",
        usage: { inputTokens: 100, outputTokens: 30, cachedTokens: 0 },
        toolCalls: [{
          callId: "p1",
          name: "plan_tasks",
          arguments: JSON.stringify({ deliveryGoals: { sandboxFiles: 1 }, items: [{ title: "导出文件", status: "IN_PROGRESS" }] }),
        }],
      };
    }
    if (stepB === 2) {
      // Model prematurely claims completion without calling run_python yet!
      await onDelta("已经全部为您生成完毕啦！".repeat(30));
      prematureDeltas = eventsB.filter((e) => e.type === "answer_delta").length;
      return { model: "gpt-test", usage: { inputTokens: 120, outputTokens: 80, cachedTokens: 0 }, toolCalls: [] };
    }
    if (stepB === 3) {
      // Self-check reflection catches the missing file and calls run_python.
      return {
        model: "gpt-test",
        usage: { inputTokens: 150, outputTokens: 50, cachedTokens: 0 },
        toolCalls: [{ callId: "py1", name: "run_python", arguments: JSON.stringify({ code: "pass", expectedOutputCount: 1 }) }],
      };
    }
    await onDelta("文件已通过校验并交付。");
    return { model: "gpt-test", usage: { inputTokens: 160, outputTokens: 20, cachedTokens: 0 }, toolCalls: [] };
  });
  await serviceB.executeTurn(42, 7, v2, (_id, type, data) => { eventsB.push({ type, data }); });
  assert.equal(prematureDeltas, 0, "unverified claim before delivery completion must never stream out early");
  const finalMsgB = (await repo.recentMessages(7)).find((m) => m.runVersion === v2 && m.role === "assistant");
  assert.equal(finalMsgB?.content, "文件已通过校验并交付。");
});

test("queued turn records startup/stage timing diagnostics and short enqueue retry preserves single-execution lease safety", async t => {
  const { db, repo } = turnFixture(t);
  const gateway = {
    async candidates() {
      return {
        managed: true,
        endpoints: [{ providerId: 1, baseUrl: "https://models.example/v1", apiKey: "k", model: "gpt-test", apiStyle: "CHAT_COMPLETIONS" as const }],
      };
    },
  };
  const billing = { async ensureAvailable() { return true; }, async chargeTokens() {} };
  const runs = new AgentRunService(repo, gateway, billing);

  t.mock.method(globalThis, "fetch", async () => new Response(
    'data: {"choices":[{"delta":{"content":"诊断计时完成"}}]}\n\ndata: [DONE]\n\n',
    { headers: { "content-type": "text/event-stream" } },
  ));

  const runVersion = (await runs.claimTurn(42, 7, "生成 Excel", [], {
    dispatch: { deepThinking: false, language: {} },
  }))!;

  // Simulate transient first enqueue error followed by immediate retry success.
  const enqueued: unknown[] = [];
  let attempts = 0;
  const dispatcher = {
    mode: "queue" as const,
    async enqueue(msg: unknown) {
      attempts += 1;
      if (attempts === 1) throw new Error("transient queue timeout");
      enqueued.push(msg);
      // Also simulate an at-least-once duplicate message in the queue.
      enqueued.push(msg);
      return true;
    },
  };

  const outcome = await enqueueTurnWithRetry(
    dispatcher,
    { userId: 42, conversationId: 7, runVersion, deepThinking: false, language: {} },
    runs,
    undefined,
    { syncRetryDelayMs: 5 },
  );
  assert.deepEqual(outcome, { queued: true, outboxFallback: false, threw: false, attempts: 2 });

  // Backdate created_at and dispatched_at slightly to verify non-zero enqueueLagMs & queueWaitMs calculation.
  db.raw.prepare(`UPDATE agent_turn SET created_at = '2026-12-29T08:00:00.000Z', dispatched_at = '2026-12-29T08:00:01.200Z'
    WHERE conversation_id = 7 AND run_version = ?`).run(runVersion);

  const deliveries = enqueued.map((body) => ({
    body,
    attempts: 1,
    acks: 0,
    ack() { this.acks += 1; },
    retry() { assert.fail("unexpected queue retry"); },
  }));
  const approvals = { async executeApprovedDecision() {}, async releaseApprovedExecution() {} };
  await runAgentRunBatch({ queue: "dinqor-agent-runs", messages: deliveries }, { runs, approvals }, { waitUntil() {} });
  assert.deepEqual(deliveries.map((d) => d.acks), [1, 1]);

  // Verify single execution and rich timing diagnostics in D1 events and Admin inspect view.
  const events = await repo.listEventsAfter(7, runVersion, 0);
  const startedEvents = events.filter((e) => e.eventType === "started");
  assert.equal(startedEvents.length, 1);
  const startedData = JSON.parse(startedEvents[0]!.dataContent);
  assert.equal(startedData.transport, "queue");
  assert.equal(startedData.dispatched, true);
  assert.equal(startedData.enqueueLagMs, 1200);
  assert.ok(typeof startedData.queueWaitMs === "number" && startedData.queueWaitMs >= 0);
  assert.ok(typeof startedData.startupWaitMs === "number" && startedData.startupWaitMs >= 1200);

  const completeEvent = events.find((e) => e.eventType === "complete");
  assert.ok(completeEvent);
  const completeData = JSON.parse(completeEvent!.dataContent);
  assert.equal(completeData.status, "ready");
  assert.ok(completeData.timing);
  assert.equal(completeData.timing.enqueueLagMs, 1200);
  assert.ok(typeof completeData.timing.contextMs === "number");
  assert.ok(typeof completeData.timing.firstModelHeadersMs === "number");
  assert.ok(typeof completeData.timing.firstAnswerDeltaMs === "number");
  assert.ok(typeof completeData.timing.totalMs === "number");

  // Admin diagnostic snapshot includes turn creation & dispatch timestamps even after completion.
  const admin = new AdminConversationService(new D1AdminConversationMapper(db as any));
  const inspected = (await admin.inspect(7, { section: "events", afterId: 0, untilId: null, limit: 50 })) as any;
  assert.ok(Array.isArray(inspected.turns) && inspected.turns.length >= 1);
  const turnRow = inspected.turns.find((row: any) => row.runVersion === runVersion);
  assert.equal(turnRow.createdAt, "2026-12-29T08:00:00.000Z");
  assert.equal(turnRow.dispatchedAt, "2026-12-29T08:00:01.200Z");
});

test("Conversation 361 verbatim replay: Turn 1 TSV paste + Turn 2 '生成excel、' mounts raw TSV, parses 46 valid + 2 unnumbered + 2 anomalies, and blocks corrupt openpyxl exitCode=1 cards", async t => {
  // Exact verbatim structure of Conversation 361 message #3788 (32 袁家岗 + 14 经纬 incl. 2 unnumbered + 19 金山 blank device + 22 empty template rows).
  const yjgRows = [
    ...[2, 3, 4, 5, 6, "7-8", 9, 10, 11].map((w, idx) =>
      `${idx + 1}\t附一院(袁家岗)\t窗口小显示屏+一体机\t南区2号楼一楼${w}号窗口\t2026.12.23\t秦渝\t正常\t正常\t正常\t正常\t正常\t${idx + 1 === 3 ? "图片" : ""}\t\t正常\t`),
    `10\t附一院(袁家岗)\t采血大屏\t南区2号楼一楼\t2026.12.23\t秦渝\t正常\t正常\t正常\t正常\t正常\t\t\t正常\t`,
    `11\t附一院(袁家岗)\t采血大屏\t南区2号楼一楼\t2026.12.23\t秦渝\t正常\t正常\t正常\t正常\t正常\t\t\t正常\t`,
    `12\t附一院(袁家岗)\t自助取号机\t南区2号楼一楼\t2026.12.23\t秦渝\t正常\t正常\t正常\t正常\t正常\t\t\t正常\t`,
    `13\t附一院(袁家岗)\t自助取号机\t南区2号楼一楼\t2026.12.23\t秦渝\t正常\t正常\t正常\t正常\t正常\t\t\t正常\t`,
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((w, idx) =>
      `${14 + idx}\t附一院(袁家岗)\t窗口小显示屏+一体机\t南区2号楼4楼${w}号窗口\t2026.12.23\t秦渝\t正常\t正常\t正常\t正常\t正常\t${w === 1 ? "图片" : ""}\t\t正常\t`),
    `22\t附一院(袁家岗)\t采血大屏\t南区2号楼4楼\t2026.12.23\t秦渝\t正常\t正常\t正常\t正常\t正常\t\t\t正常\t`,
    `23\t附一院(袁家岗)\t采血大屏\t南区2号楼4楼\t2026.12.23\t秦渝\t正常\t正常\t正常\t正常\t正常\t\t\t正常\t`,
    `24\t附一院(袁家岗)\t自助取号机\t南区2号楼4楼\t2026.12.23\t秦渝\t正常\t正常\t正常\t正常\t正常\t\t\t正常\t`,
    ...[2, 3, 4, 5, 6, 7].map((w, idx) =>
      `${25 + idx}\t附一院(袁家岗)\t窗口小显示屏+一体机\t北区9号楼1楼${w}号窗口\t2026.12.23\t秦渝\t正常\t正常\t正常\t正常\t正常\t\t${w === 2 ? "图片" : ""}\t正常\t`),
    `31\t附一院(袁家岗)\t采血大屏\t北区9号楼1楼\t2026.12.23\t秦渝\t正常\t正常\t正常\t正常\t正常\t\t\t正常\t`,
    `32\t附一院(袁家岗)\t自助取号机\t北区9号楼1楼\t2026.12.23\t秦渝\t正常\t正常\t正常\t正常\t正常\t\t图片\t正常\t`,
  ];
  const jwRows = [
    ...[1, 2, 3, 4].map((w, idx) =>
      `${33 + idx}\t附一院(经纬)\t窗口小显示屏+一体机\t检验科${w}号窗口\t2026.12.24\t秦渝\t正常\t正常\t正常\t正常\t正常\t\t${w === 1 ? "图片" : ""}\t正常\t`),
    `37\t附一院(经纬)\t窗口小显示屏+一体机\t检验科5号窗口\t2026.12.24\t秦渝\t正常\t正常\t正常\t正常\t异常\t时间慢一分钟\t图片\t已调整处理\t`,
    `\t附一院(经纬)\t自助取号机\t检验科\t2026.12.24\t秦渝\t正常\t正常\t正常\t正常\t正常\t\t\t正常\t`,
    `\t附一院(经纬)\t采血大屏\t检验科\t2026.12.24\t秦渝\t正常\t正常\t正常\t正常\t异常\t时间相差10分钟\t图片\t已调整处理\t`,
    ...["A1", "A2", "A3", "A4", "B1", "B2", "B3"].map((w, idx) =>
      `${38 + idx}\t附一院(经纬)\t窗口小显示屏+一体机\t体检${w}号窗口\t2026.12.24\t秦渝\t正常\t正常\t正常\t正常\t正常\t\t${["A2", "B1", "B2"].includes(w) ? "图片" : ""}\t正常\t`),
  ];
  const jsPendingRows = Array.from({ length: 19 }, (_, idx) =>
    `${45 + idx}\t附一院(金山)\t\t\t\t秦渝\t正常\t正常\t正常\t正常\t正常\t\t\t正常\t`);
  const blankTemplateRows = Array.from({ length: 22 }, (_, idx) =>
    `${64 + idx}\t\t\t\t\t秦渝\t正常\t正常\t正常\t正常\t正常\t\t\t正常\t`);

  const conv361Turn1 = [
    "元旦节前采血显示屏及自助取号机巡检记录表\t\t\t\t\t\t\t\t\t\t\t\t\t\t",
    "序号\t院区\t设备类型\t设备位置/编号\t巡检日期\t巡检人员\t设备是否正常使用\t显示内容是否正常\t日期是否为当天\t时分秒是否完整\t时间是否准确\t异常情况/问题描述\t现场照片/附件编号\t巡检结论\t备注",
    ...yjgRows,
    ...jwRows,
    ...jsPendingRows,
    ...blankTemplateRows,
    "帮我优化",
  ].join("\n");
  const conv361Turn2 = "生成excel、";

  // 1. Both Turn 1 (TSV + '帮我优化') and Turn 2 ('生成excel、' with trailing Chinese punctuation) activate run_python immediately.
  assert.equal(hasPastedTableData(conv361Turn1), true);
  assert.ok(new AgentToolRouter(ALL_DOC_TOOLS, conv361Turn1).visible().some((tool) => tool.name === "run_python"));
  assert.ok(new AgentToolRouter(ALL_DOC_TOOLS, conv361Turn2).visible().some((tool) => tool.name === "run_python"));

  // 2. Run Turn 1 -> Turn 2 through AgentRunService + real Python parsing of mounted SANDBOX_INPUT_DIR/user_messages.json.
  const { db, repo } = turnFixture(t);
  db.raw.exec(`INSERT INTO agent_conversation (id, user_id, title, status, run_version) VALUES (361, 19, '元旦节前采血巡检', 'ready', 1)`);
  let uploadedCount = 0;
  const attachments = {
    async resolveOwned() { return []; },
    async upload(_uid: number, file: { name: string; type: string; size: number }) {
      uploadedCount += 1;
      return { id: 420 + uploadedCount, name: file.name, contentType: file.type, size: file.size, url: `https://oss.example/${file.name}` };
    },
  } as any;

  let pythonRuns = 0;
  let parsedSummary: any = null;
  const sandboxService = new AgentCodeSandboxService(attachments, {
    configured: true,
    async info() { return { status: "ok", python: "3.12", isolation: "nsjail", packages: ["openpyxl"], fonts: { serif: true, sans: true } }; },
    async execute(input) {
      pythonRuns += 1;
      // Execute a real Python 3 stdlib parser against the actual mounted user_messages.json bytes!
      const dir = mkdtempSync(join(tmpdir(), "conv361-sandbox-"));
      try {
        for (const f of input.inputs ?? []) {
          writeFileSync(join(dir, f.name), f.bytes!);
        }
        const pyScript = [
          "import json, os, sys",
          "msgs = json.load(open(os.path.join(sys.argv[1], 'user_messages.json'), encoding='utf-8'))",
          "raw = msgs[0]['content']",
          "lines = [l for l in raw.splitlines() if '\\t' in l]",
          "valid, js_pending, blank_tpl, unnumbered, anomalies = [], 0, 0, 0, []",
          "for line in lines[2:]:",
          "    cols = line.split('\\t')",
          "    if len(cols) < 14: continue",
          "    seq, campus, dev, loc, dt = cols[0].strip(), cols[1].strip(), cols[2].strip(), cols[3].strip(), cols[4].strip()",
          "    time_ok, issue = cols[10].strip(), cols[11].strip()",
          "    if campus and dev and dt:",
          "        if not seq: unnumbered += 1",
          "        if time_ok == '异常': anomalies.append(issue)",
          "        valid.append((campus, dev))",
          "    elif '金山' in campus: js_pending += 1",
          "    else: blank_tpl += 1",
          "print(json.dumps({",
          "  'validTotal': len(valid),",
          "  'yjg': sum(1 for c, _ in valid if '袁家岗' in c),",
          "  'jw': sum(1 for c, _ in valid if '经纬' in c),",
          "  'unnumbered': unnumbered,",
          "  'anomalies': anomalies,",
          "  'jsPending': js_pending,",
          "  'blankTemplate': blank_tpl,",
          "}, ensure_ascii=False))",
        ].join("\n");
        const proc = spawnSync("python", ["-c", pyScript, dir], { encoding: "utf8" });
        if (proc.status === 0 && proc.stdout.trim()) {
          parsedSummary = JSON.parse(proc.stdout.trim());
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }

      if (pythonRuns === 1) {
        // Replay exact invocation #2417 failure from Conversation 361: openpyxl load_workbook failed with ValueError after writing corrupt .xlsx.
        return {
          exitCode: 1,
          timedOut: false,
          durationMs: 120,
          mountedInputs: (input.inputs ?? []).map((f) => f.name),
          stdout: "",
          stderr: "ValueError: invalid literal for int() with base 10: '—'",
          inspectImages: [],
          outputFiles: [{
            name: "2027年元旦节前采血设备专项巡检台账.xlsx",
            contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            size: 40698,
            bytes: new TextEncoder().encode("CORRUPT_XML_WORKBOOK"),
          }],
        };
      }
      return {
        exitCode: 0,
        timedOut: false,
        durationMs: 95,
        mountedInputs: (input.inputs ?? []).map((f) => f.name),
        stdout: JSON.stringify(parsedSummary),
        stderr: "",
        inspectImages: [],
        outputFiles: [{
          name: "2027年元旦节前采血设备专项巡检台账.xlsx",
          contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          size: 40765,
          bytes: new TextEncoder().encode("VERIFIED_XLSX_WORKBOOK"),
        }],
      };
    },
  });

  const gateway = {
    async candidates() {
      return {
        managed: true,
        endpoints: [{ providerId: 1, baseUrl: "https://models.example/v1", apiKey: "k", model: "gpt-test", apiStyle: "RESPONSES" as const }],
      };
    },
  };
  const billing = { async ensureAvailable() { return true; }, async chargeTokens() {} };
  const service = new AgentRunService(
    repo, gateway, billing, undefined, undefined, undefined, attachments,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, sandboxService,
  );

  const r1 = (await repo.claimTurn(19, 361, conv361Turn1, []))!;
  await repo.finishTurn(19, 361, r1, "已核验 46 条有效巡检记录。");

  const r2 = (await repo.claimTurn(19, 361, conv361Turn2, []))!;
  let callIdx = 0;
  let capturedSystemPrompt = "";
  t.mock.method(service as any, "callModel", async (_ep: unknown, msgs: Array<{ role: string; content: string }>, onDelta: (d: string) => Promise<void>, _sig: unknown, tools: Array<{ name: string }>) => {
    callIdx += 1;
    if (callIdx === 1) {
      capturedSystemPrompt = msgs[0]?.content ?? "";
      // Verify 0 load_tools needed on '生成excel、' and openpyxl-only instruction is active!
      assert.ok(tools.some((tool) => tool.name === "run_python"));
      assert.match(capturedSystemPrompt, /do NOT import `xlsxwriter`/);
      return {
        model: "gpt-test",
        usage: { inputTokens: 1500, outputTokens: 200, cachedTokens: 0 },
        toolCalls: [{
          callId: "c361_1",
          name: "run_python",
          arguments: JSON.stringify({ code: "attempt_1", userMessageInputs: "recent", expectedOutputCount: 1 }),
        }],
      };
    }
    if (callIdx === 2) {
      return {
        model: "gpt-test",
        usage: { inputTokens: 1650, outputTokens: 180, cachedTokens: 1400 },
        toolCalls: [{
          callId: "c361_2",
          name: "run_python",
          arguments: JSON.stringify({ code: "attempt_2", userMessageInputs: "recent", expectedOutputCount: 1 }),
        }],
      };
    }
    await onDelta("已生成并回读核验《2027年元旦节前采血设备专项巡检台账.xlsx》（46 条有效记录、2 条漏编号已补齐、2 项时间异常已单列待复核，金山院区 19 行保留待补充）。");
    return { model: "gpt-test", usage: { inputTokens: 1750, outputTokens: 60, cachedTokens: 1550 }, toolCalls: [] };
  });

  const events: Array<{ type: string; data: any }> = [];
  const turnOutcome = await service.executeTurn(19, 361, r2, (_id, type, data) => events.push({ type, data }));
  assert.equal(turnOutcome.ok, true);

  // Verify the corrupt invocation #1 workbook was withheld (only 1 artifact card emitted, never 2 duplicate cards like prod 361!).
  assert.equal(uploadedCount, 1);
  assert.equal(events.filter((e) => e.type === "artifact").length, 1);

  // Verify real Python parsed Conversation 361's mounted raw TSV identically to ground truth.
  assert.ok(parsedSummary, "local Python subprocess should parse mounted user_messages.json");
  assert.deepEqual(parsedSummary, {
    validTotal: 46,
    yjg: 32,
    jw: 14,
    unnumbered: 2,
    anomalies: ["时间慢一分钟", "时间相差10分钟"],
    jsPending: 19,
    blankTemplate: 22,
  });
});

