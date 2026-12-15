import assert from "node:assert/strict";
import test, { afterEach, mock } from "node:test";
import { AgentMemoryService } from "../.test-build/services/agent-memory-service.js";
import { AgentSkillService } from "../.test-build/services/agent-skill-service.js";
import { AgentSelfLearningService } from "../.test-build/services/agent-self-learning-service.js";
import { AgentRunService } from "../.test-build/services/agent-run-service.js";
import { AgentRecitationService } from "../.test-build/services/agent-recitation-service.js";

afterEach(() => mock.restoreAll());

class InMemoryMemoryRepo {
  rows = [];
  nextId = 1;
  async upsert(input) {
    const now = new Date().toISOString();
    const existing = this.rows.find((r) => r.userId === input.userId && r.memoryKey === input.memoryKey);
    if (existing) {
      existing.kind = input.kind;
      existing.content = input.content;
      if (input.tags) existing.tags = input.tags;
      existing.updatedAt = now;
      return { ...existing };
    }
    const created = {
      id: this.nextId++,
      userId: input.userId,
      memoryKey: input.memoryKey,
      kind: input.kind,
      content: input.content,
      tags: input.tags ?? "",
      sourceConversationId: input.sourceConversationId,
      hitCount: 0,
      lastUsedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.push(created);
    return { ...created };
  }
  async delete(userId, key) {
    const idx = this.rows.findIndex((r) => r.userId === userId && r.memoryKey === key);
    if (idx < 0) return false;
    this.rows.splice(idx, 1);
    return true;
  }
  async list(userId, limit) {
    return this.rows.filter((r) => r.userId === userId).slice(0, limit).map((r) => ({ ...r }));
  }
  async markRecalled() {}
}

class InMemorySkillRepo {
  rows = [];
  nextId = 1;
  async listActive(userId) {
    return this.rows
      .filter((r) => r.userId === userId && r.status === "ACTIVE")
      .sort((a, b) => a.skillKey.localeCompare(b.skillKey) || b.version - a.version)
      .map((r) => ({ ...r }));
  }
  async createVersion(userId, skill) {
    const prev = this.rows.filter((r) => r.userId === userId && r.skillKey === skill.skillKey);
    const version = prev.reduce((max, r) => Math.max(max, r.version), 0) + 1;
    const now = new Date().toISOString();
    const row = { id: this.nextId++, userId, ...skill, version, source: "USER", status: "ACTIVE", createdAt: now, updatedAt: now };
    this.rows.push(row);
    return { ...row };
  }
  async upsertAutoVersion(userId, skill) {
    for (const r of this.rows) {
      if (r.userId === userId && r.skillKey === skill.skillKey && r.status === "ACTIVE") r.status = "ARCHIVED";
    }
    const prev = this.rows.filter((r) => r.userId === userId && r.skillKey === skill.skillKey);
    const version = prev.reduce((max, r) => Math.max(max, r.version), 0) + 1;
    const now = new Date().toISOString();
    const row = {
      id: this.nextId++,
      userId,
      skillKey: skill.skillKey,
      version,
      name: skill.name,
      description: skill.description,
      instructions: skill.instructions,
      toolNamesJson: skill.toolNamesJson,
      source: "AUTO",
      sourceConversationId: skill.sourceConversationId,
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    };
    this.rows.push(row);
    return { ...row };
  }
  async archive(userId, id) {
    const row = this.rows.find((r) => r.id === id && r.userId === userId && r.status === "ACTIVE");
    if (!row) return false;
    row.status = "ARCHIVED";
    return true;
  }
}

test("shouldReflect skips casual Q&A and secret-bearing prompts, and triggers on corrections or multi-tool SOPs", () => {
  assert.equal(AgentSelfLearningService.shouldReflect({
    userId: 42, conversationId: 7, runVersion: 1,
    userPrompt: "今天北京天气怎么样？", finalAnswer: "晴天", toolsUsed: ["search_web"],
    hadToolSelfHeal: false, hadWeakQuizItems: false,
  }), false);

  assert.equal(AgentSelfLearningService.shouldReflect({
    userId: 42, conversationId: 7, runVersion: 1,
    userPrompt: "以后记住我的 api_key=sk-secret1234567890abcdef", finalAnswer: "不会保存密钥", toolsUsed: [],
    hadToolSelfHeal: false, hadWeakQuizItems: false,
  }), false);

  assert.equal(AgentSelfLearningService.shouldReflect({
    userId: 42, conversationId: 7, runVersion: 1,
    userPrompt: "以后写技术复盘不要加表情符号，先给结论再列数据", finalAnswer: "好的", toolsUsed: [],
    hadToolSelfHeal: false, hadWeakQuizItems: false,
  }), true);

  assert.equal(AgentSelfLearningService.shouldReflect({
    userId: 42, conversationId: 7, runVersion: 1,
    userPrompt: "研究一下 D1 索引优化并整理进我的知识库", finalAnswer: "已存入知识库", toolsUsed: ["search_web", "create_knowledge"],
    hadToolSelfHeal: false, hadWeakQuizItems: false,
  }), true);
});

test("post-turn waitUntil reflection distills LESSON memories + AUTO skills, and next turn recalls and reads them", async () => {
  const memoryRepo = new InMemoryMemoryRepo();
  const skillRepo = new InMemorySkillRepo();
  const memoryService = new AgentMemoryService(memoryRepo);
  const skillService = new AgentSkillService(skillRepo);
  const charges = [];
  const gateway = {
    async candidates() {
      return {
        managed: true,
        endpoints: [{ providerId: 1, baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "gpt-4.1", apiStyle: "RESPONSES" }],
      };
    },
  };
  const billing = { async ensureAvailable() { return true; }, async chargeTokens(c) { charges.push(c); } };
  const selfLearning = new AgentSelfLearningService(gateway, billing, memoryService, skillService);

  // Also seed a FACT memory with synonym tags to verify tag-based recall
  await memoryService.remember(42, "stack-architecture", "PROJECT", "后端采用 Cloudflare Workers 与 D1 数据库", 6, "架构 微服务 服务端 技术栈");

  const convState = {
    conversation: { id: 7, userId: 42, status: "ready", runVersion: 0 },
    messages: [],
    events: [],
    nextEventId: 1,
  };
  const repo = {
    async findOwnedConversation() { return { ...convState.conversation }; },
    async claimTurn(_u, _c, content) {
      convState.conversation.status = "running";
      convState.conversation.runVersion += 1;
      convState.messages.push({ id: convState.messages.length + 1, role: "user", kind: "message", content });
      return convState.conversation.runVersion;
    },
    async recentMessages() { return [...convState.messages]; },
    async appendEvent(conversationId, runVersion, eventType, data) {
      const id = convState.nextEventId++;
      convState.events.push({ id, conversationId, runVersion, eventType, data });
      return id;
    },
    async startToolInvocation() { return true; },
    async finishToolInvocation() {},
    async saveSpecialMessage() {},
    async finishTurn(_u, conversationId, runVersion, answer) {
      convState.conversation.status = "ready";
      convState.messages.push({ id: convState.messages.length + 1, role: "assistant", kind: "answer", content: answer });
      const id = convState.nextEventId++;
      convState.events.push({ id, conversationId, runVersion, eventType: "complete", data: { status: "ready" } });
      return { completeEventId: id };
    },
    async failTurn() { return 1; },
    async cancelTurn() { return null; },
    async isCancellationRequested() { return false; },
    async listEventsAfter() { return []; },
  };

  const runService = new AgentRunService(
    repo, gateway, billing, undefined, skillRepo, memoryService,
    ...Array(11).fill(undefined), undefined, selfLearning,
  );

  const backgroundTasks = [];
  let turnPhase = "turn1";
  let turn2Step = 0;

  mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    // Background self-learning JSON schema call (non-streaming)
    if (body.text?.format?.name === "agent_self_learning") {
      return Response.json({
        output_text: JSON.stringify({
          memories: [{
            memoryKey: "no-emoji-in-reviews",
            kind: "LESSON",
            content: "撰写复盘与周报时严禁使用表情符号，必须先给出量化结论再展开原因。",
            tags: "复盘 周报 文风 禁忌",
          }],
          skill: {
            skillKey: "weekly-tech-retro",
            name: "技术周报复盘标准流程",
            description: "当用户要求写技术周报或架构复盘时使用的标准多步核验流程。",
            instructions: "第一步：先调用 query_posts 查看本周草稿与已发文章；第二步：对比个人知识库近期记录；第三步：按「核心结论 → 关键指标 → 遗留风险」三段式输出，严禁使用表情符号。" + "详细操作规范补充说明。".repeat(120),
            toolNames: ["query_posts", "query_knowledge", "publish_post"],
          },
        }),
        usage: { input_tokens: 80, output_tokens: 45 },
      });
    }

    if (turnPhase === "turn1") {
      return new Response('data: {"type":"response.output_text.delta","delta":"好的，我已按无表情符号的先结论后数据格式重写。"}\n\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":12,"output_tokens":6}}}\n\ndata: [DONE]\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    }

    // Turn 2: verify LESSON memory + tag-matched PROJECT memory + AUTO skill catalog & read_skill!
    turn2Step++;
    assert.match(body.instructions, /\[LESSON no-emoji-in-reviews\]/);
    assert.match(body.instructions, /\[PROJECT stack-architecture\]/);
    assert.match(body.instructions, /\[weekly-tech-retro\] 技术周报复盘标准流程/);
    // Auto-learned skill must NEVER silently unlock gated publish_post!
    assert.equal(body.tools.some((t) => t.name === "publish_post"), false);
    assert.equal(body.tools.some((t) => t.name === "read_skill"), true);

    if (turn2Step === 1) {
      const events = [
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "sk_1", name: "read_skill", arguments: "" } },
        { type: "response.function_call_arguments.done", output_index: 0, call_id: "sk_1", name: "read_skill", arguments: '{"skillKey":"weekly-tech-retro"}' },
      ];
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    }
    const toolOut = body.input.find((i) => i.role === "user" && String(i.content).includes("call_id=sk_1"));
    assert.match(toolOut.content, /核心结论 → 关键指标 → 遗留风险/);
    return new Response('data: {"type":"response.output_text.delta","delta":"已按《技术周报复盘标准流程》完成架构周报。"}\n\ndata: [DONE]\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
  });

  // Turn 1: User corrects Agent & teaches SOP -> triggers background self-learning
  const v1 = await runService.claimTurn(42, 7, "不对，以后写复盘不要加表情符号，必须先给结论再列数据，按这个流程记住", []);
  await runService.executeTurn(42, 7, v1, () => {}, false, undefined, {}, (task) => backgroundTasks.push(task));
  assert.equal(backgroundTasks.length, 1);
  const learningOutcome = await backgroundTasks[0];
  assert.deepEqual(learningOutcome, { reflected: true, memoriesSaved: 1, skillSaved: "weekly-tech-retro" });
  assert.ok(charges.some((c) => c.bizKey === "conv:7:run:1:self-learn"));

  // Turn 2: Completely new phrasing ("帮我梳理服务端周报") recalls both LESSON (resident) and PROJECT (via tags) + reads AUTO skill!
  turnPhase = "turn2";
  const v2 = await runService.claimTurn(42, 7, "帮我梳理服务端周报", []);
  const res2 = await runService.executeTurn(42, 7, v2, () => {});
  assert.deepEqual(res2, { ok: true });
  assert.equal(turn2Step, 2);
  assert.equal(convState.messages.at(-1).content, "已按《技术周报复盘标准流程》完成架构周报。");
});

test("record_knowledge_quiz automatically records weak knowledge points into long-term memory", async () => {
  const memoryRepo = new InMemoryMemoryRepo();
  const memoryService = new AgentMemoryService(memoryRepo);
  const recitation = new AgentRecitationService({
    async searchMaterials() { return []; },
    async countMaterials() { return 0; },
    async createMaterial() { throw new Error("unused"); },
    async openQuiz() { throw new Error("unused"); },
    async recordQuiz() {
      return {
        attemptId: 12, materialId: 88, title: "分布式事务与幂等", score: 50,
        questionCount: 2, correctCount: 1, masteryLevel: "FAMILIAR",
        previousMasteryLevel: "NEW", reviewCount: 1, nextReviewAt: "2026-11-30T00:00:00Z",
      };
    },
  });
  const state = { conversation: { id: 7, userId: 42, status: "ready", runVersion: 0 }, messages: [], events: [], nextId: 1 };
  const repo = {
    async findOwnedConversation() { return { ...state.conversation }; },
    async claimTurn(_u, _c, content) {
      state.conversation.status = "running"; state.conversation.runVersion += 1;
      state.messages.push({ id: 1, role: "user", content }); return 1;
    },
    async recentMessages() { return state.messages; },
    async appendEvent(_c, _v, eventType, data) { const id = state.nextId++; state.events.push({ id, eventType, data }); return id; },
    async startToolInvocation() { return true; },
    async finishToolInvocation() {},
    async saveSpecialMessage() {},
    async finishTurn(_u, _c, _v, answer) { state.conversation.status = "ready"; state.messages.push({ id: 2, role: "assistant", content: answer }); return { completeEventId: 99 }; },
    async failTurn() { return 1; },
    async cancelTurn() { return null; },
    async isCancellationRequested() { return false; },
    async listEventsAfter() { return []; },
  };
  const service = new AgentRunService(
    repo,
    { async candidates() { return { managed: true, endpoints: [{ providerId: 1, baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "gpt-4.1", apiStyle: "RESPONSES" }] }; } },
    { async ensureAvailable() { return true; }, async chargeTokens() {} },
    undefined, undefined, memoryService, undefined, recitation,
  );
  mock.method(globalThis, "fetch", async () => {
    const events = [
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "q1", name: "record_knowledge_quiz", arguments: "" } },
      { type: "response.function_call_arguments.done", output_index: 0, call_id: "q1", name: "record_knowledge_quiz", arguments: JSON.stringify({
        quizSessionId: 5, verdict: "二阶段提交概念混淆", items: [
          { question: "幂等键如何配合唯一索引防重？", userAnswer: "用唯一约束", comment: "正确", credit: 1 },
          { question: "网络超时导致结果未知时能否直接自动重试非幂等发布？", userAnswer: "可以直接重试", comment: "错误，会造成重复发布", credit: 0.2 },
        ],
      }) },
    ];
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });
  let step = 0;
  mock.restoreAll();
  mock.method(globalThis, "fetch", async () => {
    step++;
    if (step === 1) {
      const events = [
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "q1", name: "record_knowledge_quiz", arguments: "" } },
        { type: "response.function_call_arguments.done", output_index: 0, call_id: "q1", name: "record_knowledge_quiz", arguments: JSON.stringify({
          quizSessionId: 5, verdict: "二阶段提交概念混淆", items: [
            { question: "幂等键如何配合唯一索引防重？", userAnswer: "用唯一约束", comment: "正确", credit: 1 },
            { question: "网络超时导致结果未知时能否直接自动重试非幂等发布？", userAnswer: "可以直接重试", comment: "错误，会造成重复发布", credit: 0.2 },
          ],
        }) },
      ];
      return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response('data: {"type":"response.output_text.delta","delta":"已记录成绩并标记薄弱点。"}\n\ndata: [DONE]\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
  });

  const v = await service.claimTurn(42, 7, '{"type":"submit_quiz","quiz_id":"5"}', []);
  await service.executeTurn(42, 7, v, () => {});
  const weakness = memoryRepo.rows.find((r) => r.memoryKey === "knowledge-weakness-88");
  assert.ok(weakness);
  assert.match(weakness.content, /网络超时导致结果未知/);
  const recalled = await memoryService.recall(42, "帮我复习一下上次错题薄弱点");
  assert.ok(recalled.some((r) => r.memoryKey === "knowledge-weakness-88"));
});
