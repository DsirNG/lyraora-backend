import assert from "node:assert/strict";
import test, { afterEach, mock } from "node:test";
import { testD1 } from "../../../scripts/test-d1.mjs";
import { D1ProjectMapper } from "../.test-build/mappers/d1-project-mapper.js";
import { AgentPlanService } from "../.test-build/services/agent-plan-service.js";
import { AgentProjectService } from "../.test-build/services/agent-project-service.js";
import { AgentRunService } from "../.test-build/services/agent-run-service.js";
import { receipt } from "../.test-build/services/agent-tool-projection.js";
import { AgentWebResearchService, DEEP_WEB_RESEARCH_BUDGET, WEB_RESEARCH_BUDGET } from "../.test-build/services/agent-web-research-service.js";

afterEach(() => mock.restoreAll());

test("multiple delegate_subtask calls in one step execute concurrently with isolated billing keys", async () => {
  const state = {
    conversation: { id: 7, userId: 42, status: "ready", runVersion: 0 },
    messages: [],
    events: [],
    nextId: 1,
  };
  const repo = {
    async findOwnedConversation() { return { ...state.conversation }; },
    async claimTurn(_u, _c, content) {
      state.conversation.status = "running";
      state.conversation.runVersion += 1;
      state.messages.push({ id: 1, role: "user", content });
      return state.conversation.runVersion;
    },
    async recentMessages() { return state.messages; },
    async appendEvent(conversationId, runVersion, eventType, data) {
      const id = state.nextId++;
      state.events.push({ id, conversationId, runVersion, eventType, data });
      return id;
    },
    async startToolInvocation() { return true; },
    async finishToolInvocation() {},
    async saveSpecialMessage() {},
    async finishTurn(_u, conversationId, runVersion, answer) {
      state.conversation.status = "ready";
      state.messages.push({ id: 2, role: "assistant", content: answer });
      const id = state.nextId++;
      state.events.push({ id, conversationId, runVersion, eventType: "complete", data: { status: "ready" } });
      return { completeEventId: id };
    },
    async failTurn() { return 1; },
    async cancelTurn() { return null; },
    async isCancellationRequested() { return false; },
    async listEventsAfter() { return []; },
  };

  let inFlightQueries = 0;
  let maxConcurrentQueries = 0;
  const charges = [];
  const contentTools = {
    async execute(_userId, name, args) {
      inFlightQueries++;
      maxConcurrentQueries = Math.max(maxConcurrentQueries, inFlightQueries);
      await new Promise((resolve) => setTimeout(resolve, 25));
      inFlightQueries--;
      return {
        data: { matched: name, search: args.search },
        answer: `Found ${name} for ${args.search}`,
      };
    },
  };

  const service = new AgentRunService(
    repo,
    { async candidates() { return { managed: true, endpoints: [{ providerId: 1, baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "gpt-4.1", apiStyle: "RESPONSES" }] }; } },
    { async ensureAvailable() { return true; }, async chargeTokens(c) { charges.push(c); } },
    ...Array(9).fill(undefined),
    contentTools,
  );

  mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    const inputText = JSON.stringify(body.input);
    let events;
    if (body.instructions.includes("只读取证子智能体")) {
      const isPosts = inputText.includes("调研历史博客");
      if (!inputText.includes("Found query_")) {
        const toolName = isPosts ? "query_posts" : "query_plans";
        const search = isPosts ? "D1" : "Weekly";
        events = [
          { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: `sub_${toolName}`, name: toolName, arguments: "" } },
          { type: "response.function_call_arguments.done", output_index: 0, call_id: `sub_${toolName}`, name: toolName, arguments: JSON.stringify({ search }) },
          { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 3 } } },
        ];
      } else {
        events = [
          { type: "response.output_text.delta", delta: isPosts ? "子结论A：已有 D1 历史文章。" : "子结论B：已有 Weekly 计划。" },
          { type: "response.completed", response: { usage: { input_tokens: 12, output_tokens: 4 } } },
        ];
      }
    } else if (!inputText.includes("Tool output for call_id=")) {
      // Parent step 1: dispatch 2 subtasks in parallel!
      events = [
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "del_1", name: "delegate_subtask", arguments: "" } },
        { type: "response.function_call_arguments.done", output_index: 0, call_id: "del_1", name: "delegate_subtask", arguments: JSON.stringify({ objective: "调研历史博客", tools: ["query_posts"] }) },
        { type: "response.output_item.added", output_index: 1, item: { type: "function_call", call_id: "del_2", name: "delegate_subtask", arguments: "" } },
        { type: "response.function_call_arguments.done", output_index: 1, call_id: "del_2", name: "delegate_subtask", arguments: JSON.stringify({ objective: "调研发文计划", tools: ["query_plans"] }) },
        { type: "response.completed", response: { usage: { input_tokens: 20, output_tokens: 8 } } },
      ];
    } else {
      assert.match(inputText, /子结论A/);
      assert.match(inputText, /子结论B/);
      events = [
        { type: "response.output_text.delta", delta: "综合两路并发调研：已有 D1 博客与 Weekly 计划。" },
        { type: "response.completed", response: { usage: { input_tokens: 30, output_tokens: 10 } } },
      ];
    }
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });

  const v = await service.claimTurn(42, 7, "同时帮我查历史博客和发文计划", []);
  const res = await service.executeTurn(42, 7, v, () => {}, true);
  assert.deepEqual(res, { ok: true });
  assert.equal(maxConcurrentQueries, 2, "Subtask read-only queries must run concurrently");
  const bizKeys = charges.map((c) => c.bizKey);
  assert.equal(new Set(bizKeys).size, bizKeys.length, `Billing keys must be unique: ${bizKeys.join(", ")}`);
  assert.ok(bizKeys.includes("conv:7:run:1:subtask:p1:1"));
  assert.ok(bizKeys.includes("conv:7:run:1:subtask:p2:1"));
  assert.ok(!bizKeys.some((k) => k.includes("delegate-synthesis")), "Parallel subtasks skip redundant child synthesis");
  const subtaskEvents = state.events.filter((e) => e.eventType === "tool_result" && e.data.tool === "delegate_subtask");
  assert.equal(subtaskEvents.length, 2);
  assert.notEqual(subtaskEvents[0].data.invocationId, subtaskEvents[1].data.invocationId);
  const progressStages = state.events
    .filter((e) => e.eventType === "tool_progress" && e.data.tool === "delegate_subtask")
    .map((e) => e.data.stage);
  assert.ok(progressStages.some((s) => s.startsWith("子任务 #1/2（第 1 步）：")));
  assert.ok(progressStages.some((s) => s.startsWith("子任务 #2/2（第 1 步）：")));
  assert.ok(!progressStages.some((s) => /^子任务 \d+\/\d+：/.test(s)), "Step counter must not masquerade as subtask total 1/5 or 2/5");
  const compacted = receipt(subtaskEvents[0].data);
  assert.equal(compacted.result.objective, "调研历史博客");
  assert.equal(compacted.result.completed, true);
  assert.match(compacted.result.findings, /子结论A/);
  assert.equal(state.messages.at(-1).content, "综合两路并发调研：已有 D1 博客与 Weekly 计划。");
});

test("deepThinking unlocks expanded web research search and page-read budgets", async () => {
  const service = new AgentWebResearchService({
    async search(input) { return [{ title: input.query, url: `https://docs.openai.com/${encodeURIComponent(input.query)}`, snippet: "ok" }]; },
    async read(url) { return { url, content: "content ".repeat(300) }; },
  });
  const standard = service.createSession();
  const deep = service.createSession({ deepThinking: true });
  assert.deepEqual(standard.budget, WEB_RESEARCH_BUDGET);
  assert.deepEqual(deep.budget, DEEP_WEB_RESEARCH_BUDGET);

  const signal = new AbortController().signal;
  for (let i = 0; i < 6; i++) {
    const res = await deep.search({ query: `topic-${i}` }, signal);
    assert.equal(res.results.length, 1);
  }
  for (let i = 0; i < 8; i++) {
    const res = await deep.read({ url: `https://docs.openai.com/page-${i}` }, signal);
    assert.equal(res.results.length, 1);
  }
});

test("plan_tasks followed by delegate_subtask calls runs subtasks concurrently with isolated project image vision and document tools", async (t) => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  t.after(() => db.close());

  db.sqlite.exec(`
    INSERT INTO agent_project(id, user_id, name) VALUES (10, 42, '吊脚楼');
    INSERT INTO agent_conversation(id, user_id, title, run_version) VALUES (300, 42, '重试排版', 1), (321, 42, '当前核对', 0);
    INSERT INTO agent_project_binding(conversation_id, project_id) VALUES (300, 10), (321, 10);
    INSERT INTO agent_message(id, conversation_id, run_version, role, kind, content)
      VALUES (2802, 300, 1, 'assistant', 'artifact', '${JSON.stringify({
        kind: "gallery",
        id: "gal-e01",
        title: "第一集《攥着的牙》",
        items: [
          { position: 1, assetId: 360 },
          { position: 2, assetId: 361 },
          { position: 3, assetId: 362 },
          { position: 4, assetId: 363 },
          { position: 5, assetId: 388 },
        ],
      })}');
    INSERT INTO agent_project_revision(project_id, path, version, state, content, source_conversation, source_turn, request_key)
      VALUES (10, '吊脚饭/04-人物资产图与引用规范', 1, 'confirmed', 'P01-A 现年舅舅 491', 300, 1, 'init-doc');
  `);

  const state = {
    conversation: { id: 321, userId: 42, status: "ready", runVersion: 0 },
    messages: [],
    events: [],
    nextId: 1,
  };
  const repo = {
    async findOwnedConversation() { return { ...state.conversation }; },
    async claimTurn(_u, _c, content) {
      state.conversation.status = "running";
      state.conversation.runVersion += 1;
      state.messages.push({ id: 1, role: "user", content });
      return state.conversation.runVersion;
    },
    async recentMessages() { return state.messages; },
    async appendEvent(conversationId, runVersion, eventType, data) {
      const id = state.nextId++;
      state.events.push({ id, conversationId, runVersion, eventType, data });
      return id;
    },
    async startToolInvocation() { return true; },
    async finishToolInvocation() {},
    async saveSpecialMessage() {},
    async finishTurn(_u, conversationId, runVersion, answer) {
      state.conversation.status = "ready";
      state.messages.push({ id: 2, role: "assistant", content: answer });
      const id = state.nextId++;
      state.events.push({ id, conversationId, runVersion, eventType: "complete", data: { status: "ready" } });
      return { completeEventId: id };
    },
    async failTurn() { return 1; },
    async cancelTurn() { return null; },
    async isCancellationRequested() { return false; },
    async listEventsAfter() { return []; },
  };

  let inFlightSubtaskModel = 0;
  let maxConcurrentSubtaskModel = 0;
  let sawFourImagesInStep2 = false;
  let sawFiveImagesInStep3 = false;

  const imagesStub = {
    batchCount() { return 1; },
    async findOwned(_userId, id) {
      return { id, assetId: id, url: `https://cdn.example/frame-${id}.png`, title: `frame-${id}`, contentType: "image/png" };
    },
  };
  const plansStub = {
    async replace(_u, _c, _r, args) {
      return { eventId: 1, result: { ok: true, total: args.items.length, unfinished: 1, items: args.items } };
    },
  };
  const projectService = new AgentProjectService(new D1ProjectMapper(db.binding));

  const service = new AgentRunService(
    repo,
    { async candidates() { return { managed: true, endpoints: [{ providerId: 1, baseUrl: "https://models.example/v1", apiKey: "sk-test", model: "vision-model", apiStyle: "CHAT_COMPLETIONS" }] }; } },
    { async ensureAvailable() { return true; }, async chargeTokens() {} },
    undefined, undefined, undefined, undefined, undefined, undefined, plansStub, undefined,
    imagesStub, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined,
    projectService,
  );

  const sseResponse = (delta) =>
    new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });

  mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    const sys = body.messages?.[0]?.content ?? "";
    if (sys.includes("只读取证子智能体")) {
      inFlightSubtaskModel++;
      maxConcurrentSubtaskModel = Math.max(maxConcurrentSubtaskModel, inFlightSubtaskModel);
      await new Promise((r) => setTimeout(r, 25));
      inFlightSubtaskModel--;

      const lastUserText = String(body.messages.at(-1)?.content ?? "");
      const imageMessages = body.messages.filter((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image_url"));

      if (lastUserText.includes("核对#2802位置1至5")) {
        const offeredTools = (body.tools ?? []).map((tool) => tool.function.name);
        assert.ok(offeredTools.includes("read_project_image"));
        assert.ok(offeredTools.includes("search_project_media"));
        assert.ok(!offeredTools.includes("write_project_document"));

        if (imageMessages.length === 0) {
          return sseResponse({
            tool_calls: [1, 2, 3, 4].map((pos, idx) => ({
              index: idx,
              id: `img_${pos}`,
              function: { name: "read_project_image", arguments: JSON.stringify({ messageId: 2802, position: pos }) },
            })),
          });
        }
        if (imageMessages.length === 4) {
          sawFourImagesInStep2 = true;
          return sseResponse({
            content: "第1至4页已核完：红线乳牙特写。",
            tool_calls: [{
              index: 0,
              id: "img_5",
              function: { name: "read_project_image", arguments: JSON.stringify({ messageId: 2802, position: 5 }) },
            }],
          });
        }
        assert.equal(imageMessages.length, 5);
        assert.match(lastUserText, /阶段笔记（第 2 步）：第1至4页已核完/);
        sawFiveImagesInStep3 = true;
        return sseResponse({ content: "#2802 第1至5页全部核对完毕，无缺页。" });
      }

      // Subtask 2: read_project_document
      if (!lastUserText.includes("P01-A 现年舅舅")) {
        return sseResponse({
          tool_calls: [{
            index: 0,
            id: "doc_1",
            function: { name: "read_project_document", arguments: JSON.stringify({ path: "吊脚饭/04-人物资产图与引用规范" }) },
          }],
        });
      }
      return sseResponse({ content: "人物规范已核对：现年舅舅为491。" });
    }

    // Parent loop
    const hasSubtaskResults = JSON.stringify(body.messages).includes("全部核对完毕");
    if (!hasSubtaskResults) {
      return sseResponse({
        tool_calls: [
          {
            index: 0,
            id: "plan_1",
            function: {
              name: "plan_tasks",
              arguments: JSON.stringify({
                items: [
                  { title: "并行补核前两集原图与规范", status: "IN_PROGRESS" },
                  { title: "汇总档案", status: "PENDING" },
                ],
              }),
            },
          },
          {
            index: 1,
            id: "sub_1",
            function: {
              name: "delegate_subtask",
              arguments: JSON.stringify({ objective: "核对#2802位置1至5", tools: ["read_project_image"] }),
            },
          },
          {
            index: 2,
            id: "sub_2",
            function: {
              name: "delegate_subtask",
              arguments: JSON.stringify({ objective: "核对人物资产规范文档", tools: ["read_project_document"] }),
            },
          },
        ],
      });
    }
    return sseResponse({ content: "前两集5页原图与人物规范均已并发核对完成。" });
  });

  const v = await service.claimTurn(42, 321, "按计划并行核对《吊脚饭》第一集前5页图片与知识库规范", []);
  const res = await service.executeTurn(42, 321, v, () => {}, true);
  assert.deepEqual(res, { ok: true });
  assert.equal(maxConcurrentSubtaskModel, 2, "Subtasks after plan_tasks must still execute concurrently");
  assert.equal(sawFourImagesInStep2, true);
  assert.equal(sawFiveImagesInStep3, true);
  assert.equal(state.messages.at(-1).content, "前两集5页原图与人物规范均已并发核对完成。");
});

test("subtask deduplicates repeated search_project_media calls and runs post-loop vision synthesis when read_project_image finishes on step 5", async (t) => {
  const db = testD1(new URL("../migrations/", import.meta.url));
  t.after(() => db.close());

  db.sqlite.exec(`
    INSERT INTO agent_project(id, user_id, name) VALUES (10, 42, '吊脚楼');
    INSERT INTO agent_conversation(id, user_id, title, run_version) VALUES (313, 42, '重试排版', 1), (321, 42, '当前核对', 0);
    INSERT INTO agent_project_binding(conversation_id, project_id) VALUES (313, 10), (321, 10);
    INSERT INTO agent_attachment(id, user_id, object_key, name, content_type, size_bytes)
      VALUES (223, 42, 'agent/42/e02-24.png', 'e02-24.png', 'image/png', 1024);
    INSERT INTO agent_message(id, conversation_id, run_version, role, kind, content)
      VALUES (2900, 313, 1, 'assistant', 'artifact', '${JSON.stringify({
        kind: "gallery",
        id: "gal-e02",
        title: "《吊脚饭》第二集｜床底那碗饭",
        items: [{ position: 24, attachmentId: 223 }],
      })}');
  `);

  const state = {
    conversation: { id: 321, userId: 42, status: "ready", runVersion: 0 },
    messages: [],
    events: [],
    nextId: 1,
  };
  const repo = {
    async findOwnedConversation() { return { ...state.conversation }; },
    async claimTurn(_u, _c, content) {
      state.conversation.status = "running";
      state.conversation.runVersion += 1;
      state.messages.push({ id: 1, role: "user", content });
      return state.conversation.runVersion;
    },
    async recentMessages() { return state.messages; },
    async appendEvent(conversationId, runVersion, eventType, data) {
      const id = state.nextId++;
      state.events.push({ id, conversationId, runVersion, eventType, data });
      return id;
    },
    async startToolInvocation() { return true; },
    async finishToolInvocation() {},
    async saveSpecialMessage() {},
    async finishTurn(_u, conversationId, runVersion, answer) {
      state.conversation.status = "ready";
      state.messages.push({ id: 2, role: "assistant", content: answer });
      const id = state.nextId++;
      state.events.push({ id, conversationId, runVersion, eventType: "complete", data: { status: "ready" } });
      return { completeEventId: id };
    },
    async failTurn() { return 1; },
    async cancelTurn() { return null; },
    async isCancellationRequested() { return false; },
    async listEventsAfter() { return []; },
  };

  const attachmentsStub = {
    async resolveOwned(_userId, refs) {
      return refs.map((ref) => ({
        id: ref.id,
        name: `att-${ref.id}.png`,
        url: `https://cdn.example/att-${ref.id}.png`,
        contentType: "image/png",
        size: 1024,
      }));
    },
  };

  const mapper = new D1ProjectMapper(db.binding);
  let mediaSearchDbCalls = 0;
  const origMedia = mapper.media.bind(mapper);
  mapper.media = async (scope, query, position, offset, messageId = 0, attachmentId = 0) => {
    if (messageId === 0) mediaSearchDbCalls++;
    return origMedia(scope, query, position, offset, messageId, attachmentId);
  };
  const projectService = new AgentProjectService(mapper);

  const charges = [];
  const service = new AgentRunService(
    repo,
    { async candidates() { return { managed: true, endpoints: [{ providerId: 1, baseUrl: "https://models.example/v1", apiKey: "sk-test", model: "vision-model", apiStyle: "CHAT_COMPLETIONS" }] }; } },
    { async ensureAvailable() { return true; }, async chargeTokens(c) { charges.push(c); } },
    undefined, undefined, undefined,
    attachmentsStub,
    ...Array(18).fill(undefined),
    projectService,
  );

  const sseResponse = (delta) =>
    new Response(`data: ${JSON.stringify({ choices: [{ delta }], usage: { prompt_tokens: 10, completion_tokens: 4 } })}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });

  let childStepCalls = 0;
  let sawAttachedImageInFinalSynthesis = false;
  mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    const sys = body.messages?.[0]?.content ?? "";
    if (sys.includes("只读取证子智能体")) {
      const lastUserText = String(body.messages.at(-1)?.content ?? "");
      if (lastUserText.includes("复核索引")) {
        return sseResponse({ content: "索引核对无误。" });
      }
      childStepCalls++;
      const offeredTools = (body.tools ?? []).map((tool) => tool.function.name);
      const imageMessages = body.messages.filter((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image_url"));
      if (childStepCalls === 1 || childStepCalls === 2) {
        return sseResponse({
          tool_calls: [{
            index: 0,
            id: `s_${childStepCalls}`,
            function: { name: "search_project_media", arguments: JSON.stringify({ position: 24 }) },
          }],
        });
      }
      if (childStepCalls === 3 || childStepCalls === 4) {
        assert.match(lastUserText, /请勿重复调用/);
        return sseResponse({
          tool_calls: [{
            index: 0,
            id: `s_other_${childStepCalls}`,
            function: { name: "search_project_media", arguments: JSON.stringify({ position: 24, offset: childStepCalls * 12 }) },
          }],
        });
      }
      if (childStepCalls === 5) {
        assert.ok(offeredTools.includes("read_project_image"));
        return sseResponse({
          tool_calls: [{
            index: 0,
            id: "read_24",
            function: { name: "read_project_image", arguments: JSON.stringify({ messageId: 2900, position: 24 }) },
          }],
        });
      }
      assert.equal(offeredTools.length, 0);
      assert.equal(imageMessages.length, 1);
      sawAttachedImageInFinalSynthesis = true;
      return sseResponse({ content: "第24页实见文字：床底那只蓝边缺口碗空了；画面：西屋床沿灶灰上有湿印。" });
    }
    const serialized = JSON.stringify(body.messages);
    if (!serialized.includes("蓝边缺口碗空了")) {
      return sseResponse({
        tool_calls: [
          {
            index: 0,
            id: "sub_a",
            function: { name: "delegate_subtask", arguments: JSON.stringify({ objective: "核对#2900位置24", tools: ["read_project_image"] }) },
          },
          {
            index: 1,
            id: "sub_b",
            function: { name: "delegate_subtask", arguments: JSON.stringify({ objective: "复核索引", tools: ["search_project_media"] }) },
          },
        ],
      });
    }
    return sseResponse({ content: "第24页视觉核验已完成。" });
  });

  const v = await service.claimTurn(42, 321, "并行测试第二集第24张原图读取", []);
  const res = await service.executeTurn(42, 321, v, () => {}, true);
  assert.deepEqual(res, { ok: true });
  assert.equal(mediaSearchDbCalls, 3, "Identical search_project_media({position:24}) on step 2 must be deduplicated without hitting D1");
  assert.equal(sawAttachedImageInFinalSynthesis, true);
  const subtaskResults = state.events.filter((e) => e.eventType === "tool_result" && e.data.tool === "delegate_subtask");
  assert.equal(subtaskResults.length, 2);
  const visionSubtask = subtaskResults.find((e) => e.data.result.objective === "核对#2900位置24");
  assert.equal(visionSubtask.data.result.completed, true);
  assert.match(visionSubtask.data.result.findings, /蓝边缺口碗空了/);
  assert.ok(charges.some((c) => c.bizKey.endsWith(":subtask:p1:final")));
});

test("follow-up turn inherits persisted unfinished planJson, triggers self-check, and transitions lingering IN_PROGRESS step to PAUSED if turn stops", async () => {
  const initialPlan = [
    { title: "逐页补核前两集并更新档案", status: "IN_PROGRESS" },
    { title: "核对母稿和版本冲突", status: "PENDING" },
    { title: "整理全剧正文供审阅", status: "PENDING" },
  ];
  const state = {
    conversation: {
      id: 321,
      userId: 42,
      status: "ready",
      runVersion: 1,
      planJson: JSON.stringify(initialPlan),
    },
    messages: [
      { id: 1, role: "user", content: "按三步计划整理《吊脚饭》前两集档案" },
      { id: 2, role: "assistant", content: "已建立三步计划，正在执行第一步。" },
    ],
    events: [],
    nextId: 1,
  };
  const repo = {
    async findOwnedConversation() { return { ...state.conversation }; },
    async claimTurn(_u, _c, content) {
      state.conversation.status = "running";
      state.conversation.runVersion += 1;
      state.messages.push({ id: state.messages.length + 1, role: "user", content });
      return state.conversation.runVersion;
    },
    async recentMessages() { return state.messages; },
    async appendEvent(conversationId, runVersion, eventType, data) {
      const id = state.nextId++;
      state.events.push({ id, conversationId, runVersion, eventType, data });
      return id;
    },
    async startToolInvocation() { return true; },
    async finishToolInvocation() {},
    async saveSpecialMessage() {},
    async finishTurn(_u, conversationId, runVersion, answer) {
      state.conversation.status = "ready";
      state.messages.push({ id: state.messages.length + 1, role: "assistant", content: answer });
      const id = state.nextId++;
      state.events.push({ id, conversationId, runVersion, eventType: "complete", data: { status: "ready" } });
      return { completeEventId: id };
    },
    async failTurn() { return 1; },
    async cancelTurn() { return null; },
    async isCancellationRequested() { return false; },
    async listEventsAfter() { return []; },
  };
  const plans = new AgentPlanService({
    async replace(_u, conversationId, runVersion, items) {
      state.conversation.planJson = JSON.stringify(items);
      return repo.appendEvent(conversationId, runVersion, "plan", items);
    },
  });
  const contentTools = {
    async execute() {
      return { data: { posts: [] }, answer: "暂无匹配记录" };
    },
  };
  const service = new AgentRunService(
    repo,
    { async candidates() { return { managed: true, endpoints: [{ providerId: 1, baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "gpt-4.1", apiStyle: "RESPONSES" }] }; } },
    { async ensureAvailable() { return true; }, async chargeTokens() {} },
    undefined, undefined, undefined, undefined, undefined, undefined, plans, undefined, undefined, contentTools,
  );

  let modelTurn = 0;
  let sawPersistedPlanInInstructions = false;
  mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    modelTurn++;
    if (String(body.instructions ?? "").includes("逐页补核前两集并更新档案")) {
      sawPersistedPlanInInstructions = true;
    }
    let events;
    if (modelTurn === 1) {
      // Follow-up turn executes a tool WITHOUT calling plan_tasks again
      events = [
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "q1", name: "query_posts", arguments: "" } },
        { type: "response.function_call_arguments.done", output_index: 0, call_id: "q1", name: "query_posts", arguments: JSON.stringify({ search: "吊脚饭" }) },
      ];
    } else if (modelTurn === 2) {
      // Model tries to stop early without closing or pausing the persisted 3-step plan
      events = [{ type: "response.output_text.delta", delta: "目前已查完第一批，要不要继续？" }];
    } else {
      // Even after reflection self-check, suppose the model still stops with text due to a blocker without calling plan_tasks
      const inputJson = JSON.stringify(body.input);
      assert.match(inputJson, /still has 3 unfinished step/);
      events = [{ type: "response.output_text.delta", delta: "因缺少原图授权暂时停在第一步，确认后继续。" }];
    }
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });

  const liveEvents = [];
  const v = await service.claimTurn(42, 321, "继续执行刚才的计划", []);
  const res = await service.executeTurn(42, 321, v, (_id, eventType, data) => liveEvents.push({ eventType, data }));
  assert.deepEqual(res, { ok: true });
  assert.equal(sawPersistedPlanInInstructions, true, "System instructions must include persisted unfinished planJson");
  assert.equal(modelTurn, 3, "TurnReview self-check must fire using inherited unfinished plan count");
  assert.ok(liveEvents.some((e) => e.eventType === "reflection"));
  const finalPlan = JSON.parse(state.conversation.planJson);
  assert.equal(finalPlan[0].status, "PAUSED", "Lingering IN_PROGRESS step must automatically transition to PAUSED when turn stops");
  assert.match(finalPlan[0].note, /已暂停/);
  const planEvents = liveEvents.filter((e) => e.eventType === "plan");
  assert.equal(planEvents.length, 1);
  assert.equal(planEvents[0].data[0].status, "PAUSED");
});

test("delegate_subtask streams tool_start, subagent progress snapshots, coalesced tool_delta, and compacts coordinator context", async () => {
  const state = {
    conversation: { id: 401, userId: 42, status: "ready", runVersion: 0 },
    messages: [],
    events: [],
    nextId: 1,
  };
  const repo = {
    async findOwnedConversation() { return { ...state.conversation }; },
    async claimTurn(_u, _c, content) {
      state.conversation.status = "running";
      state.conversation.runVersion += 1;
      state.messages.push({ id: 1, role: "user", content });
      return state.conversation.runVersion;
    },
    async recentMessages() { return state.messages; },
    async appendEvent(conversationId, runVersion, eventType, data) {
      const id = state.nextId++;
      state.events.push({ id, conversationId, runVersion, eventType, data });
      return id;
    },
    async startToolInvocation() { return true; },
    async finishToolInvocation() {},
    async saveSpecialMessage() {},
    async finishTurn(_u, conversationId, runVersion, answer) {
      state.conversation.status = "ready";
      state.messages.push({ id: 2, role: "assistant", content: answer });
      const id = state.nextId++;
      state.events.push({ id, conversationId, runVersion, eventType: "complete", data: { status: "ready" } });
      return { completeEventId: id };
    },
    async failTurn() { return 1; },
    async cancelTurn() { return null; },
    async isCancellationRequested() { return false; },
    async listEventsAfter() { return []; },
  };

  const contentTools = {
    async execute(_userId, _name, args) {
      return {
        data: { posts: [{ id: 11, title: `Matched ${args.search}` }] },
        answer: `找到 1 篇匹配「${args.search}」的文章`,
      };
    },
  };

  const service = new AgentRunService(
    repo,
    { async candidates() { return { managed: true, endpoints: [{ providerId: 1, baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "gpt-4.1", apiStyle: "RESPONSES" }] }; } },
    { async ensureAvailable() { return true; }, async chargeTokens() {} },
    ...Array(9).fill(undefined),
    contentTools,
  );

  let coordinatorFollowupInput = "";
  mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    const inputText = JSON.stringify(body.input);
    let events;
    if (body.instructions.includes("只读取证子智能体")) {
      if (!inputText.includes("找到 1 篇匹配")) {
        events = [
          { type: "response.output_text.delta", delta: "我会先按规范检索前端相关文章。" },
          { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "sub_posts", name: "query_posts", arguments: "" } },
          { type: "response.function_call_arguments.done", output_index: 0, call_id: "sub_posts", name: "query_posts", arguments: JSON.stringify({ search: "交互测试" }) },
          { type: "response.completed", response: { usage: { input_tokens: 15, output_tokens: 6 } } },
        ];
      } else {
        events = [
          { type: "response.output_text.delta", delta: "已完成前端规范核查，共找到 1 篇匹配文章。" },
          { type: "response.completed", response: { usage: { input_tokens: 18, output_tokens: 7 } } },
        ];
      }
    } else if (!inputText.includes("Tool output for call_id=")) {
      events = [
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "del_ui", name: "delegate_subtask", arguments: "" } },
        {
          type: "response.function_call_arguments.done",
          output_index: 0,
          call_id: "del_ui",
          name: "delegate_subtask",
          arguments: JSON.stringify({
            name: "Frontend integration",
            objective: "核查前端页面交互",
            brief: "检查历史文章与测试约定，确认是否缺少前端交互测试。",
            tools: ["query_posts"],
          }),
        },
        { type: "response.completed", response: { usage: { input_tokens: 20, output_tokens: 9 } } },
      ];
    } else {
      coordinatorFollowupInput = inputText;
      events = [
        { type: "response.output_text.delta", delta: "主智能体已核对子智能体结果。" },
        { type: "response.completed", response: { usage: { input_tokens: 25, output_tokens: 8 } } },
      ];
    }
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });

  const liveEvents = [];
  const v = await service.claimTurn(42, 401, "喊个子智能体帮我查前端交互测试", []);
  const res = await service.executeTurn(42, 401, v, (id, eventType, data) => liveEvents.push({ id, eventType, data }), true);
  assert.deepEqual(res, { ok: true });

  const startEvt = liveEvents.find((e) => e.eventType === "tool_start" && e.data.tool === "delegate_subtask");
  assert.ok(startEvt, "Expected tool_start event for delegate_subtask");
  assert.equal(startEvt.data.args.name, "Frontend integration");
  assert.equal(startEvt.data.model, "gpt-4.1");
  assert.equal(startEvt.data.reasoning, "medium");

  const deltaEvts = liveEvents.filter((e) => e.eventType === "tool_delta" && e.data.tool === "delegate_subtask");
  assert.ok(deltaEvts.length >= 2, "Expected coalesced live tool_delta events for subagent steps");
  assert.ok(deltaEvts.every((e) => e.id === 0), "tool_delta must remain ephemeral (id === 0)");
  assert.ok(!state.events.some((e) => e.eventType === "tool_delta"), "tool_delta must not be written to D1 events");

  const progressSnapshots = state.events
    .filter((e) => e.eventType === "tool_progress" && e.data.tool === "delegate_subtask" && e.data.subagent)
    .map((e) => e.data.subagent);
  assert.ok(progressSnapshots.length >= 3);
  const doneToolSnap = progressSnapshots.find((snap) =>
    Array.isArray(snap.entries) && snap.entries.some((entry) => entry.kind === "tool" && entry.tool === "query_posts" && entry.status === "done"),
  );
  assert.ok(doneToolSnap, "Expected tool_progress snapshot containing completed inner tool entry");
  assert.equal(doneToolSnap.name, "Frontend integration");
  assert.equal(doneToolSnap.model, "gpt-4.1");

  const resultEvt = state.events.find((e) => e.eventType === "tool_result" && e.data.tool === "delegate_subtask");
  assert.ok(resultEvt);
  assert.equal(resultEvt.data.result.name, "Frontend integration");
  assert.equal(resultEvt.data.result.model, "gpt-4.1");
  assert.equal(resultEvt.data.result.reasoning, "medium");
  assert.equal(typeof resultEvt.data.result.durationMs, "number");
  assert.ok(Array.isArray(resultEvt.data.result.entries));
  assert.ok(resultEvt.data.result.entries.some((e) => e.kind === "text" && e.text.includes("我会先按规范检索前端相关文章")));
  assert.ok(resultEvt.data.result.entries.some((e) => e.kind === "tool" && e.tool === "query_posts" && e.args?.search === "交互测试"));

  assert.ok(!coordinatorFollowupInput.includes("\"entries\""), "Coordinator follow-up prompt must not receive raw UI transcript entries");
  assert.ok(!coordinatorFollowupInput.includes("\"briefPreview\""), "Coordinator follow-up prompt must not receive duplicate briefPreview");

  const compacted = receipt(resultEvt.data);
  assert.equal(compacted.result.name, "Frontend integration");
  assert.equal(compacted.result.model, "gpt-4.1");
  assert.equal(compacted.result.reasoning, "medium");
  assert.equal(compacted.result.entries, undefined);
  assert.equal(compacted.result.briefPreview, undefined);
});
