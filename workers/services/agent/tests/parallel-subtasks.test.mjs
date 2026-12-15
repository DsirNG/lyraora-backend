import assert from "node:assert/strict";
import test, { afterEach, mock } from "node:test";
import { testD1 } from "../../../scripts/test-d1.mjs";
import { D1ProjectMapper } from "../.test-build/mappers/d1-project-mapper.js";
import { AgentProjectService } from "../.test-build/services/agent-project-service.js";
import { AgentRunService } from "../.test-build/services/agent-run-service.js";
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
