import assert from "node:assert/strict";
import test, { afterEach, mock } from "node:test";
import { AgentConfigService } from "../.test-build/services/agent-config-service.js";
import { AgentRunService } from "../.test-build/services/agent-run-service.js";
import { AgentPlanService } from "../.test-build/services/agent-plan-service.js";
import { AgentToolApprovalService } from "../.test-build/services/agent-tool-approval-service.js";

afterEach(() => mock.restoreAll());

function createHarness() {
  const state = {
    conversation: { id: 7, userId: 42, status: "ready", runVersion: 0, planJson: null },
    messages: [],
    events: [],
    nextEventId: 1,
  };
  const appendEvent = async (conversationId, runVersion, eventType, data) => {
    const id = state.nextEventId++;
    state.events.push({ id, conversationId, runVersion, eventType, data });
    return id;
  };
  return {
    state,
    repository: {
      async findOwnedConversation(userId, conversationId) {
        return userId === 42 && conversationId === 7 ? { ...state.conversation } : null;
      },
      async claimTurn(_userId, _conversationId, content) {
        state.conversation.status = "running";
        state.conversation.runVersion += 1;
        state.messages.push({ id: state.messages.length + 1, role: "user", kind: "message", content });
        return state.conversation.runVersion;
      },
      async recentMessages() {
        return state.messages.filter((m) => !m.kind || ["message", "answer", "compaction"].includes(m.kind));
      },
      async startToolInvocation() { return true; },
      async finishToolInvocation() {},
      appendEvent,
      async saveSpecialMessage(_userId, conversationId, runVersion, kind, content) {
        const serialized = typeof content === "string" && ["thought", "reflection", "compaction"].includes(kind)
          ? content : JSON.stringify(content);
        state.messages.push({ id: state.messages.length + 1, conversationId, runVersion, role: "assistant", kind, content: serialized });
      },
      async finishTurn(_userId, conversationId, runVersion, answer) {
        state.conversation.status = "ready";
        state.messages.push({ id: state.messages.length + 1, role: "assistant", kind: "answer", content: answer });
        return { completeEventId: await appendEvent(conversationId, runVersion, "complete", { status: "ready" }) };
      },
      async failTurn(_userId, conversationId, runVersion, message) {
        state.conversation.status = "failed";
        return appendEvent(conversationId, runVersion, "error", message);
      },
      async cancelTurn() { return null; },
      async isCancellationRequested() { return false; },
      async listEventsAfter() { return []; },
    },
  };
}

for (const mode of [true, "none", "minimal", "low", "medium", "high", "xhigh", "max"]) for (const apiStyle of ["RESPONSES", "CHAT_COMPLETIONS"]) {
  test(`OpenAI ${apiStyle} ${mode} streams reasoning thoughts and pairs multi-step tool outputs via native call_id`, async () => {
    const { repository, state } = createHarness();
    const service = new AgentRunService(
      repository,
      { async candidates() { return { managed: true, endpoints: [{ providerId: 1, baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "o4-mini", apiStyle }] }; } },
      { async ensureAvailable() { return true; }, async chargeTokens() {} },
      ...Array(9).fill(undefined),
      { async execute(_u, name) { return { data: { posts: [{ id: 12, title: "Workers Agent" }] }, answer: `queried ${name}` }; } },
    );

    let step = 0;
    mock.method(globalThis, "fetch", async (_url, init) => {
      const body = JSON.parse(init.body);
      step++;
      if (apiStyle === "RESPONSES") {
        assert.deepEqual(body.reasoning, mode === "none" ? { effort: "none" } : { effort: mode === true ? "medium" : mode, summary: "detailed" });
      } else {
        assert.equal(body.reasoning_effort, mode === true ? "medium" : mode);
      }
      if (step === 2) {
        if (apiStyle === "RESPONSES") {
          assert.equal(body.input.some((item) => item.type === "function_call"), false);
          const assistantEcho = body.input.find((item) => item.role === "assistant" && String(item.content).includes("call_openai_1"));
          const out = body.input.find((item) => item.role === "user" && String(item.content).includes("call_id=call_openai_1"));
          assert.ok(assistantEcho);
          assert.ok(out);
          assert.match(out.content, /Workers Agent/);
        } else {
          const assistantMsg = body.messages.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
          const toolMsg = body.messages.find((m) => m.role === "tool");
          assert.equal(assistantMsg.tool_calls[0].id, "call_openai_1");
          assert.equal(assistantMsg.reasoning_content, "先查询用户的草稿列表再汇总。");
          assert.equal(toolMsg.tool_call_id, "call_openai_1");
          assert.match(toolMsg.content, /Workers Agent/);
        }
      }
      const events = apiStyle === "RESPONSES"
        ? (step === 1
          ? [
            { type: "response.reasoning_summary_text.delta", delta: "先查询用户的草稿列表再汇总。" },
            { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "call_openai_1", name: "query_posts", arguments: "{}" } },
            { type: "response.function_call_arguments.done", output_index: 0, call_id: "call_openai_1", name: "query_posts", arguments: '{"status":"draft"}' },
            { type: "response.completed", response: { usage: { input_tokens: 15, output_tokens: 6 } } },
          ]
          : [
            { type: "response.reasoning_summary_text.delta", delta: "已拿到草稿 ID 12。" },
            { type: "response.output_text.delta", delta: "找到草稿《Workers Agent》（ID: 12）。" },
            { type: "response.completed", response: { usage: { input_tokens: 25, output_tokens: 8 } } },
          ])
        : (step === 1
          ? [
            { choices: [{ delta: { reasoning_content: "先查询用户的草稿列表再汇总。", tool_calls: [{ index: 0, id: "call_openai_1", function: { name: "query_posts", arguments: '{"status":"draft"}' } }] } }] },
            { choices: [], usage: { prompt_tokens: 15, completion_tokens: 6 } },
          ]
          : [
            { choices: [{ delta: { reasoning_content: "已拿到草稿 ID 12。", content: "找到草稿《Workers Agent》（ID: 12）。" } }] },
            { choices: [], usage: { prompt_tokens: 25, completion_tokens: 8 } },
          ]);
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    });

    const version = await service.claimTurn(42, 7, "帮我看看有哪些草稿", []);
    const liveEvents = [];
    const res = await service.executeTurn(42, 7, version, (_id, event, data) => liveEvents.push({ event, data }), mode);
    assert.deepEqual(res, { ok: true });
    assert.equal(step, 2);
    assert.equal(liveEvents.filter((e) => e.event === "thought").length, 2);
    assert.equal(state.messages.filter((m) => m.kind === "thought").length, 2);
    assert.equal(state.messages.at(-1).content, "找到草稿《Workers Agent》（ID: 12）。");
  });
}

test("deepThinking transparently falls back when a non-reasoning OpenAI model rejects reasoning params with 400", async () => {
  const { repository, state } = createHarness();
  const service = new AgentRunService(
    repository,
    { async candidates() { return { managed: true, endpoints: [{ providerId: 1, baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "gpt-4o", apiStyle: "RESPONSES" }] }; } },
    { async ensureAvailable() { return true; }, async chargeTokens() {} },
  );
  const payloads = [];
  mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    payloads.push(body);
    if (body.reasoning) {
      return Response.json({ error: { message: "Unsupported parameter: reasoning" } }, { status: 400 });
    }
    return new Response('data: {"type":"response.output_text.delta","delta":"Fallback succeeded."}\n\ndata: [DONE]\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
  });

  const version = await service.claimTurn(42, 7, "你好", []);
  const result = await service.executeTurn(42, 7, version, () => {}, true);
  assert.deepEqual(result, { ok: true });
  assert.equal(payloads.length, 2);
  assert.ok(payloads[0].reasoning);
  assert.equal(payloads[1].reasoning, undefined);
  assert.equal(state.messages.at(-1).content, "Fallback succeeded.");
});

test("recoverable tool validation errors feed back as structured observations so the model self-heals", async () => {
  const { repository, state } = createHarness();
  const plans = new AgentPlanService({
    async replace(_u, conversationId, runVersion, items) {
      state.conversation.planJson = JSON.stringify(items);
      return repository.appendEvent(conversationId, runVersion, "plan", items);
    },
  });
  const service = new AgentRunService(
    repository,
    { async candidates() { return { managed: true, endpoints: [{ providerId: 1, baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "gpt-4.1", apiStyle: "RESPONSES" }] }; } },
    { async ensureAvailable() { return true; }, async chargeTokens() {} },
    undefined, undefined, undefined, undefined, undefined, undefined, plans,
  );

  let attempt = 0;
  mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    attempt++;
    let events;
    if (attempt === 1) {
      // Invalid plan: two IN_PROGRESS steps at once -> AgentPlanError(400)
      events = [
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "c1", name: "plan_tasks", arguments: "" } },
        { type: "response.function_call_arguments.done", output_index: 0, call_id: "c1", name: "plan_tasks", arguments: JSON.stringify({
          items: [{ title: "Step 1", status: "IN_PROGRESS" }, { title: "Step 2", status: "IN_PROGRESS" }],
        }) },
      ];
    } else if (attempt === 2) {
      const output = body.input.find((i) => i.role === "user" && String(i.content).includes("call_id=c1"));
      assert.match(output.content, /INVALID_PLAN/);
      assert.match(output.content, /只能有一个进行中的步骤/);
      // Model self-corrects plan
      events = [
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "c2", name: "plan_tasks", arguments: "" } },
        { type: "response.function_call_arguments.done", output_index: 0, call_id: "c2", name: "plan_tasks", arguments: JSON.stringify({
          items: [{ title: "Step 1", status: "DONE" }, { title: "Step 2", status: "DONE" }],
        }) },
      ];
    } else {
      events = [{ type: "response.output_text.delta", delta: "计划已修正并全部完成。" }];
    }
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });

  const version = await service.claimTurn(42, 7, "帮我规划两步任务", []);
  const res = await service.executeTurn(42, 7, version, () => {});
  assert.deepEqual(res, { ok: true });
  assert.equal(attempt, 3);
  assert.equal(state.conversation.status, "ready");
  assert.equal(state.messages.at(-1).content, "计划已修正并全部完成。");
});

test("an empty continuation after saving an unfinished plan does not finalize the opening text", async () => {
  const { repository, state } = createHarness();
  const plans = new AgentPlanService({
    async replace(_u, conversationId, runVersion, items) {
      state.conversation.planJson = JSON.stringify(items);
      return repository.appendEvent(conversationId, runVersion, "plan", items);
    },
  });
  const service = new AgentRunService(
    repository,
    { async candidates() { return { managed: true, endpoints: [{ providerId: 1, baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "o4-mini", apiStyle: "RESPONSES" }] }; } },
    { async ensureAvailable() { return true; }, async chargeTokens() {} },
    undefined, undefined, undefined, undefined, undefined, undefined, plans,
  );
  let requests = 0;
  mock.method(globalThis, "fetch", async () => {
    const events = ++requests === 1 ? [
      { type: "response.output_text.delta", delta: "我会生成 MusicXML 文件。" },
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "p1", name: "plan_tasks", arguments: "" } },
      { type: "response.function_call_arguments.done", output_index: 0, call_id: "p1", name: "plan_tasks", arguments: JSON.stringify({
        items: [{ title: "转录乐谱", status: "IN_PROGRESS" }, { title: "交付文件", status: "PENDING" }],
      }) },
    ] : [];
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });

  const version = await service.claimTurn(42, 7, "转录乐谱并附上 MusicXML 文件", []);
  await service.executeTurn(42, 7, version, () => {});

  assert.equal(requests, 2);
  assert.match(state.conversation.planJson, /IN_PROGRESS/);
  assert.equal(state.conversation.status, "failed");
  assert.equal(state.messages.some((message) => message.kind === "answer"), false);
  assert.equal(state.events.some((event) => event.eventType === "complete"), false);
  assert.match(state.events.at(-1).data, /剩余步骤尚未完成/);
});

test("deepThinking emits reflection self-check when the model stops before closing its own unfinished plan", async () => {
  const { repository, state } = createHarness();
  const plans = new AgentPlanService({
    async replace(_u, conversationId, runVersion, items) {
      state.conversation.planJson = JSON.stringify(items);
      return repository.appendEvent(conversationId, runVersion, "plan", items);
    },
  });
  const service = new AgentRunService(
    repository,
    { async candidates() { return { managed: true, endpoints: [{ providerId: 1, baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "o4-mini", apiStyle: "RESPONSES" }] }; } },
    { async ensureAvailable() { return true; }, async chargeTokens() {} },
    undefined, undefined, undefined, undefined, undefined, undefined, plans,
  );

  let callIndex = 0;
  mock.method(globalThis, "fetch", async () => {
    callIndex++;
    let events;
    if (callIndex === 1) {
      events = [
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "p1", name: "plan_tasks", arguments: "" } },
        { type: "response.function_call_arguments.done", output_index: 0, call_id: "p1", name: "plan_tasks", arguments: JSON.stringify({
          items: [{ title: "调研资料", status: "IN_PROGRESS" }],
        }) },
      ];
    } else if (callIndex === 2) {
      // Prematurely stops with unfinished plan!
      events = [{ type: "response.output_text.delta", delta: "我已经建立好计划了。" }];
    } else if (callIndex === 3) {
      // Reflection triggered -> closes plan!
      events = [
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "p2", name: "plan_tasks", arguments: "" } },
        { type: "response.function_call_arguments.done", output_index: 0, call_id: "p2", name: "plan_tasks", arguments: JSON.stringify({
          items: [{ title: "调研资料", status: "DONE" }],
        }) },
      ];
    } else {
      events = [{ type: "response.output_text.delta", delta: "已完成全部调研步骤并核验收口。" }];
    }
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });

  const version = await service.claimTurn(42, 7, "深入调研并完成计划", []);
  const live = [];
  const res = await service.executeTurn(42, 7, version, (_id, event, data) => live.push({ event, data }), true);
  assert.deepEqual(res, { ok: true });
  assert.ok(live.some((e) => e.event === "reflection"));
  assert.equal(state.messages.filter((m) => m.kind === "reflection").length, 1);
  assert.equal(state.messages.at(-1).content, "已完成全部调研步骤并核验收口。");
});

test("approved MCP calls resume through continueAfterApproval and long histories compact cleanly", async () => {
  const { repository, state } = createHarness();
  for (let i = 0; i < 38; i++) {
    state.messages.push({
      id: i + 1,
      role: i % 2 === 0 ? "user" : "assistant",
      kind: i % 2 === 0 ? "message" : "answer",
      content: `历史对话片段 #${i + 1}`,
    });
  }
  const mcp = {
    async callApprovedTool() { return { metrics: { errorRate: "0.02%", region: "ap-east-1" } }; },
  };
  const service = new AgentRunService(
    repository,
    { async candidates() { return { managed: true, endpoints: [{ providerId: 1, baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "gpt-4.1", apiStyle: "RESPONSES" }] }; } },
    { async ensureAvailable() { return true; }, async chargeTokens() {} },
  );

  let pending = null;
  const approvalRepo = {
    async createPendingApproval(input) {
      pending = { id: 15, ...input, status: "PENDING", decisionReason: null, decidedAt: null, createdAt: "", updatedAt: "" };
      return { approval: pending, eventId: 99 };
    },
    async listApprovals() { return [pending]; },
    async decideApproval() {
      pending.status = "APPROVED";
      state.conversation.status = "running";
      return { kind: "decided", approval: pending, argumentsJson: pending.argumentsJson };
    },
    async completeInvocation() { return 100; },
    async failInvocation() { return 101; },
  };
  const approvalService = new AgentToolApprovalService(approvalRepo, repository, {
    async findSucceeded() { return null; },
    async sync() { return null; },
  }, mcp);
  approvalService.setContinuationRunner((input) => service.continueAfterApproval(input));

  mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    if (JSON.stringify(body).includes("mcp__ops__metrics")) {
      return new Response('data: {"type":"response.output_text.delta","delta":"香港节点当前错误率为 0.02%，服务运行正常。"}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    }
    assert.match(JSON.stringify(body.input), /早期对话摘要/);
    return new Response('data: {"type":"response.output_text.delta","delta":"长对话压缩后正常回答。"}\n\ndata: [DONE]\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
  });

  const v1 = await service.claimTurn(42, 7, "结合上文继续总结", []);
  await service.executeTurn(42, 7, v1, () => {});
  assert.equal(state.messages.filter((m) => m.kind === "compaction").length, 1);

  await approvalService.requestRemoteTool(
    42, 7, v1,
    { fullName: "mcp__ops__metrics", serverId: 3, serverName: "Ops MCP", toolName: "metrics" },
    { region: "ap-east-1" },
  );
  await approvalService.decide(42, 7, 15, true, null);
  assert.equal(state.conversation.status, "ready");
  assert.equal(state.messages.at(-1).content, "香港节点当前错误率为 0.02%，服务运行正常。");
});

test("presentation generation preserves user-selected reasoning effort and defaults legacy deepThinking to 'medium'", async () => {
  const { repository } = createHarness();
  const presentations = {
    async create(_u, _c, _k, deck) { return { id: "b".repeat(32), version: 1, status: "queued", deck }; },
    async action() { throw new Error("unused"); },
  };
  const service = new AgentRunService(
    repository,
    { async candidates() { return { managed: true, endpoints: [{ providerId: 1, baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "gpt-6-luna", apiStyle: "RESPONSES" }] }; } },
    { async ensureAvailable() { return true; }, async chargeTokens() {} },
    ...Array(13).fill(undefined),
    presentations,
  );
  const efforts = [];
  mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    efforts.push(body.reasoning);
    return new Response('data: {"type":"response.output_text.delta","delta":"已规划好 6 页深蓝主题 PPT。"}\n\ndata: [DONE]\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const v1 = await service.claimTurn(42, 7, "帮我制作一份 6 页深蓝主题 PPT", []);
  assert.deepEqual(await service.executeTurn(42, 7, v1, () => {}, true), { ok: true });
  const v2 = await service.claimTurn(42, 7, "帮我制作一份 6 页深蓝主题 PPT", []);
  assert.deepEqual(await service.executeTurn(42, 7, v2, () => {}, "high"), { ok: true });
  assert.deepEqual(efforts, [
    { effort: "medium", summary: "detailed" },
    { effort: "high", summary: "detailed" },
  ]);
});

test("Responses falls back from detailed to auto reasoning summary when upstream rejects detailed with 400, and collects multi-part reasoning", async () => {
  const { repository, state } = createHarness();
  const service = new AgentRunService(
    repository,
    { async candidates() { return { managed: true, endpoints: [{ providerId: 1, baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "o4-mini", apiStyle: "RESPONSES" }] }; } },
    { async ensureAvailable() { return true; }, async chargeTokens() {} },
  );

  const seenReasonings = [];
  mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    seenReasonings.push(body.reasoning);
    if (body.reasoning?.summary === "detailed") {
      return new Response(JSON.stringify({ error: { message: "detailed unsupported" } }), { status: 400 });
    }
    const events = [
      { type: "response.reasoning_summary_part.added", summary_index: 0 },
      { type: "response.reasoning_summary_text.delta", delta: "**分析需求**" },
      { type: "response.reasoning_summary_part.added", summary_index: 1 },
      { type: "response.reasoning_summary_text.done", text: "确定采用简洁无边框大纲先搭建结构。" },
      { type: "response.output_text.delta", delta: "已完成分析。" },
      { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 5 } } },
    ];
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });

  const v1 = await service.claimTurn(42, 7, "分析一下任务", []);
  assert.deepEqual(await service.executeTurn(42, 7, v1, () => {}, "medium"), { ok: true });
  assert.deepEqual(seenReasonings, [
    { effort: "medium", summary: "detailed" },
    { effort: "medium", summary: "auto" },
  ]);
  const thoughtMsg = state.messages.find((m) => m.kind === "thought");
  assert.equal(thoughtMsg.content, "**分析需求**\n\n确定采用简洁无边框大纲先搭建结构。");
});

test("Ultra is advertised only for supported Agent models with Max enabled", async () => {
  const gateway = { async candidates() {
    return { availableModels: [
      { model: "gpt-6.3-astra", reasoningEfforts: ["medium", "max"] },
      { model: "openai/gpt-6.2-sol-2026-10-01", reasoningEfforts: ["max"] },
      { model: "gpt-6-luna", reasoningEfforts: ["max"] },
      { model: "gpt-6-sol", reasoningEfforts: ["max"] },
      { model: "gpt-6.3-astra", reasoningEfforts: ["high", "xhigh"] },
      { model: "some-alias", reasoningEfforts: ["max"] },
    ] };
  }};
  const config = await new AgentConfigService({}, {}, gateway).getConfig(null);
  assert.deepEqual(config.availableModels.map(row => !!row.supportsUltra), [true, true, false, false, false, false]);
  assert.ok(config.availableModels.every(row => !row.reasoningEfforts.includes("ultra")));
});

for (const apiStyle of ["RESPONSES", "CHAT_COMPLETIONS"]) {
  test("Ultra exposes proactive delegation and sends Max to " + apiStyle, async () => {
    const { repository } = createHarness();
    const endpoint = { providerId: 1, model: "gpt-6.2-sol", apiStyle, baseUrl: "https://example.test/v1",
      apiKey: "test", reasoningEfforts: ["medium", "max"] };
    const service = new AgentRunService(repository, { async candidates() { return { managed: true, endpoints: [endpoint] }; } },
      { async ensureAvailable() { return true; }, async chargeTokens() {} });
    const requests = [];
    mock.method(globalThis, "fetch", async (_url, init) => {
      requests.push(JSON.parse(init.body));
      const event = apiStyle === "RESPONSES" ? { type: "response.output_text.delta", delta: "Done" }
        : { choices: [{ delta: { content: "Done" } }] };
      return new Response("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    });
    for (const mode of ["ultra", "max"]) {
      const version = await service.claimTurn(42, 7, "Compare the two alternatives.", []);
      assert.deepEqual(await service.executeTurn(42, 7, version, () => {}, mode), { ok: true });
      const body = requests.at(-1);
      assert.equal(body.reasoning?.effort ?? body.reasoning_effort, "max");
      const policy = body.instructions ?? body.messages.filter(m => m.role === "system").map(m => m.content).join("\n");
      assert.equal(policy.includes("proactively use delegate_subtask"), mode === "ultra");
      if (mode === "ultra") assert.ok(body.tools.some(tool => (tool.name ?? tool.function?.name) === "delegate_subtask"));
    }
    endpoint.model = "gpt-6-luna";
    const version = await service.claimTurn(42, 7, "Hello", []);
    await service.executeTurn(42, 7, version, () => {}, "ultra");
    assert.equal(requests.length, 2);
  });
}
