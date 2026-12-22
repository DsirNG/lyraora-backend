import assert from "node:assert/strict";
import test from "node:test";
import { handleAgentApprovalRequest } from "../.test-build/controllers/agent-approval-controller.js";
import { AgentToolApprovalService } from "../.test-build/services/agent-tool-approval-service.js";
import { AgentContentToolsError } from "../.test-build/services/agent-content-tools-service.js";
import { AgentPublicationError } from "../.test-build/mappers/content-agent-publication-mapper.js";

function createHarness({ existing = null, syncResult = null, syncError = null, lookupError = null, mcp = null, pictures, contentTools = null } = {}) {
  const state = { pending: null, decision: null, failed: [], completed: [], finished: [], syncs: [] };
  const repository = {
    async createPendingApproval(input) {
      state.pending = {
        id: 11,
        ...input,
        summaryJson: input.summaryJson,
        status: "PENDING",
        decisionReason: null,
        decidedAt: null,
        createdAt: "2026-10-10T00:00:00.000Z",
        updatedAt: "2026-10-10T00:00:00.000Z",
      };
      return { approval: state.pending, eventId: 52 };
    },
    async listApprovals(userId, conversationId) {
      return userId === 42 && conversationId === 7 ? [state.pending].filter(Boolean) : null;
    },
    async decideApproval(userId, conversationId, approvalId, approved, reason) {
      if (userId !== 42 || conversationId !== 7 || approvalId !== 11) return { kind: "not_found" };
      if (state.pending.status !== "PENDING") return { kind: "conflict" };
      state.pending.status = approved ? "APPROVED" : "REJECTED";
      state.pending.decisionReason = reason;
      state.decision = approved;
      return { kind: "decided", approval: state.pending, argumentsJson: state.pending.argumentsJson };
    },
    async completeInvocation(...args) { state.completed.push(args); return 54; },
    async failInvocation(...args) { state.failed.push(args); return 55; },
  };
  const turns = { async finishTurn(...args) { state.finished.push(args); } };
  const publication = {
    async findSucceeded(...args) {
      state.lookup = args;
      if (lookupError) throw lookupError;
      return existing;
    },
    async sync(...args) {
      state.syncs.push(args);
      if (syncError) throw syncError;
      return syncResult;
    },
  };
  return { service: new AgentToolApprovalService(repository, turns, publication, mcp, contentTools, undefined, undefined, pictures), state };
}

test("picture approval only delivers the prior preview, in order, after confirmation", async () => {
  const sent = [];
  const snapshot = {id:crypto.randomUUID(), title:"第三集", wechatCaption:"猫与花", items:[{assetId:9},{assetId:4}]};
  const pictures = {store:{latestPicture:async (owner,conversation) => owner===42 && conversation===7 ? {turn:2,snapshot} : undefined},
    platform:{target:async()=>({appId:"wx1",nickname:"我的号"}),draft:async body=>{sent.push(body);return {externalId:"draft-1",localPostId:17,delivery:"draft"};}}};
  const {service,state} = createHarness({contentTools:{},pictures});
  const request = (turn, args={categoryId:"ai",tags:["猫"]}) => service.requestContentMutation(42,7,turn,"sync_wechat_pictures",args);
  await assert.rejects(request(2));
  await assert.rejects(request(3,{}));
  await assert.rejects(request(3,{assetIds:[7]}));
  const result = await request(3);
  assert.match(result.approval.summary.reason,/第三集.*2 张.*我的号.*不公开/);
  assert.equal(sent.length,0);
  await service.decide(42,7,11,true,null);
  assert.deepEqual(sent,[{categoryId:"ai",tags:["猫"],userId:42,appId:"wx1",previewId:snapshot.id,title:"第三集",caption:"猫与花",assetIds:[9,4]}]);
  assert.equal(state.completed[0][4].externalId,"draft-1");
  assert.equal(state.completed[0][4].localPostId,17);
  assert.equal(state.syncs.length,0);
  await request(4);
  snapshot.id=crypto.randomUUID();
  await service.decide(42,7,11,true,null);
  assert.equal(sent.length,1);
  assert.equal(state.failed.length,1);
});

test("publisher approval stores a canonical, owner-bound summary and fingerprint", async () => {
  const { service, state } = createHarness();
  const requested = await service.requestPublishPost(42, 7, 3, { platform: "csdn", postId: 77 });

  assert.equal(requested.eventId, 52);
  assert.equal(requested.approval.id, 11);
  assert.equal(requested.approval.status, "PENDING");
  assert.equal(state.pending.toolName, "publish_post");
  assert.equal(state.pending.argumentsJson, '{"platform":"csdn","postId":77}');
  assert.match(state.pending.requestFingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(requested.approval.summary, {
    tool: "publish_post",
    reason: "将文章 #77同步到 csdn，可能公开内容并触发平台操作",
    args: { postId: 77, platform: "csdn" },
  });
});

test("publisher approval rejects unsupported platforms and extra model arguments", async () => {
  const { service } = createHarness();
  await assert.rejects(service.requestPublishPost(42, 7, 3, { postId: 77, platform: "local" }),
    (error) => error.status === 400);
  await assert.rejects(service.requestPublishPost(42, 7, 3, { postId: 77, platform: "juejin", userId: 99 }),
    (error) => error.status === 400);
});

test("rejecting an approval records the decision and never contacts Content", async () => {
  const { service, state } = createHarness();
  await service.requestPublishPost(42, 7, 3, { postId: 77, platform: "csdn" });
  const result = await service.decide(42, 7, 11, false, "not now");

  assert.equal(result.status, "REJECTED");
  assert.equal(result.decisionReason, "not now");
  assert.equal(state.syncs.length, 0);
  assert.equal(state.failed[0][4], "用户拒绝审批");
  assert.equal(state.finished[0][3], "好的，已取消这次文章同步操作。");
});

test("approving an already-succeeded publication reconciles it without a duplicate sync", async () => {
  const alreadyPublished = { platform: "csdn", externalId: "9007199254740993", url: "https://csdn.test/post" };
  const { service, state } = createHarness({ existing: alreadyPublished });
  await service.requestPublishPost(42, 7, 3, { postId: 77, platform: "csdn" });
  const result = await service.decide(42, 7, 11, true, null);

  assert.equal(result.status, "APPROVED");
  assert.equal(state.syncs.length, 0);
  assert.deepEqual(state.completed[0].at(-1), { ...alreadyPublished, postId: 77 });
  assert.match(state.finished[0][3], /https:\/\/csdn\.test\/post/);
});

test("approving a new publication calls Content once and persists the result", async () => {
  const published = { platform: "csdn", externalId: "post-77", url: null };
  const { service, state } = createHarness({ syncResult: published });
  await service.requestPublishPost(42, 7, 3, { postId: 77, platform: "csdn" });
  await service.decide(42, 7, 11, true, null);

  assert.deepEqual(state.lookup, [42, 77, "csdn"]);
  assert.deepEqual(state.syncs, [[42, 77, "csdn"]]);
  assert.deepEqual(state.completed[0].at(-1), { ...published, postId: 77 });
  assert.match(state.finished[0][3], /平台文章 ID：post-77/);
});

test("forced WeChat update skips the already-synced shortcut and asks Content to update the draft in place", async () => {
  const alreadyPublished = { platform: "wechat_mp", externalId: "old-draft-id", url: "https://mp.weixin.qq.com/" };
  const { service, state } = createHarness({ existing: alreadyPublished, syncResult: alreadyPublished });
  const requested = await service.requestPublishPost(42, 7, 3, { postId: 132, platform: "wechat_mp", force: true });
  assert.equal(state.pending.argumentsJson, '{"force":true,"platform":"wechat_mp","postId":132}');
  assert.match(requested.approval.summary.reason, /更新已同步到 微信公众号草稿箱的草稿/);

  await service.decide(42, 7, 11, true, null);
  assert.deepEqual(state.syncs, [[42, 132, "wechat_mp", { force: true }]]);
  assert.match(state.finished[0][3], /已用站内最新内容和封面更新/);
});

test("WeChat receipt reports whether the real cover or a placeholder was used", async () => {
  const fallback = { platform: "wechat_mp", externalId: "draft-x", url: "https://mp.weixin.qq.com/", coverSource: "fallback", draftAction: "created" };
  const { service, state } = createHarness({ syncResult: fallback });
  await service.requestPublishPost(42, 7, 3, { postId: 132, platform: "wechat_mp" });
  await service.decide(42, 7, 11, true, null);
  assert.match(state.finished[0][3], /纯色占位封面/);

  const real = { ...fallback, coverSource: "post_cover", draftAction: "updated" };
  const second = createHarness({ existing: real, syncResult: real });
  await second.service.requestPublishPost(42, 7, 3, { postId: 132, platform: "wechat_mp", force: true });
  await second.service.decide(42, 7, 11, true, null);
  assert.match(second.state.finished[0][3], /封面已使用文章配置的封面图/);
});

test("force is only accepted for WeChat Official Account", async () => {
  const { service } = createHarness();
  await assert.rejects(service.requestPublishPost(42, 7, 3, { postId: 77, platform: "csdn", force: true }),
    (error) => error.status === 400);
  await assert.rejects(service.requestPublishPost(42, 7, 3, { postId: 77, platform: "wechat_mp", force: "yes" }),
    (error) => error.status === 400);
});

test("an unconfirmed remote result is journaled as unknown and never retried", async () => {
  const { service, state } = createHarness({
    syncError: new Error("connection lost"),
  });
  await service.requestPublishPost(42, 7, 3, { postId: 77, platform: "csdn" });
  await service.decide(42, 7, 11, true, null);

  assert.equal(state.syncs.length, 1);
  assert.equal(state.failed[0][5], true);
  assert.equal(state.finished[0][3], "发布请求结果暂时无法确认，系统没有自动重试，避免重复发文。请先检查目标平台，再决定是否重新发起。");
});

test("remote MCP tools require owner approval, then execute once with the immutable argument snapshot", async () => {
  const calls = [];
  const mcp = {
    async callApprovedTool(...args) { calls.push(args); return { text: ["remote result"] }; },
  };
  const { service, state } = createHarness({ mcp });
  const tool = { fullName: "mcp__search__lookup", serverId: 18, serverName: "Search MCP", toolName: "lookup" };
  const request = await service.requestRemoteTool(42, 7, 3, tool, { query: "d1" });
  assert.equal(state.pending.toolName, tool.fullName);
  assert.deepEqual(JSON.parse(state.pending.argumentsJson), {
    serverId: 18, remoteToolName: "lookup", arguments: { query: "d1" },
  });
  assert.match(request.approval.summary.reason, /第三方 MCP/);
  assert.deepEqual(calls, []);

  await service.decide(42, 7, 11, true, null);
  assert.deepEqual(calls, [[42, 18, "lookup", { query: "d1" }]]);
  assert.equal(state.completed.length, 1);
  assert.match(state.finished[0][3], /remote result/);
});

test("remote MCP tool execution with an uncertain outcome is never retried", async () => {
  let calls = 0;
  const mcp = { async callApprovedTool() { calls += 1; throw new Error("connection lost after send"); } };
  const { service, state } = createHarness({ mcp });
  await service.requestRemoteTool(42, 7, 3,
    { fullName: "mcp__search__lookup", serverId: 18, serverName: "Search MCP", toolName: "lookup" },
    { query: "d1" });
  await service.decide(42, 7, 11, true, null);
  assert.equal(calls, 1);
  assert.equal(state.failed[0][5], true);
  assert.match(state.finished[0][3], /没有自动重试/);
});

test("schedule_plan stores an immutable owner approval and executes once with its invocation id", async () => {
  const calls = [];
  const contentTools = { async executeApprovedMutation(...args) {
    calls.push(args);
    return { data: { ok: true, plan: { id: 18, topic: "D1 的正确用法" } }, answer: "定时发文计划已创建：D1 的正确用法。" };
  } };
  const { service, state } = createHarness({ contentTools });
  const requested = await service.requestContentMutation(42, 7, 3, "schedule_plan", {
    topic: "D1 的正确用法", triggerTime: "09:30",
  });

  assert.equal(state.pending.toolName, "schedule_plan");
  assert.deepEqual(JSON.parse(state.pending.argumentsJson), { topic: "D1 的正确用法", triggerTime: "09:30" });
  assert.match(requested.approval.summary.reason, /创建自动发文计划/);
  assert.equal(calls.length, 0);
  await service.decide(42, 7, 11, true, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 42);
  assert.equal(calls[0][1], "schedule_plan");
  assert.equal(calls[0][3], state.pending.invocationId);
  assert.equal(state.completed.length, 1);
  assert.equal(state.finished[0][3], "定时发文计划已创建：D1 的正确用法。");
});

test("approved idempotent reminder creation retries a transient Content response with the same key", async () => {
  const calls = [];
  const contentTools = { async executeApprovedMutation(...args) {
    calls.push(args);
    if (calls.length === 1) throw new AgentContentToolsError(503, "Content unavailable");
    return { data: { ok: true, reminder: { id: 19 } }, answer: "定时邮件提醒已创建。" };
  } };
  const { service, state } = createHarness({ contentTools });
  await service.requestContentMutation(42, 7, 3, "email_reminder", {
    recipientEmail: "owner@example.com", subject: "周报", message: "本周进展", scheduledAt: "2026-10-12T09:00:00+08:00",
  });
  await service.decide(42, 7, 11, true, null);

  assert.equal(calls.length, 2);
  assert.equal(calls[0][3], calls[1][3]);
  assert.equal(state.completed.length, 1);
  assert.equal(state.failed.length, 0);
});

test("approval routes authenticate, scope by owner, and validate decisions", async () => {
  const calls = [];
  const service = {
    async list(userId, conversationId) {
      calls.push(["list", userId, conversationId]);
      return userId === 42 ? [] : null;
    },
    async decide(...args) {
      calls.push(["decide", ...args]);
      return { id: args[2], status: args[3] ? "APPROVED" : "REJECTED" };
    },
  };
  const user = async () => 42;
  const listResponse = await handleAgentApprovalRequest(
    new Request("https://agent.test/api/agent/conversations/7/approvals"), service, user,
  );
  const decisionResponse = await handleAgentApprovalRequest(new Request(
    "https://agent.test/api/agent/conversations/7/approvals/11/decision",
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ approved: false, reason: "cancel" }) },
  ), service, user);
  const invalidResponse = await handleAgentApprovalRequest(new Request(
    "https://agent.test/api/agent/conversations/7/approvals/11/decision",
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ approved: "yes" }) },
  ), service, user);
  const unauthorized = await handleAgentApprovalRequest(
    new Request("https://agent.test/api/agent/conversations/7/approvals"), service,
    async () => Response.json({ code: 401 }, { status: 401 }),
  );

  assert.equal(listResponse.status, 200);
  assert.deepEqual((await listResponse.json()).data, []);
  assert.equal(decisionResponse.status, 200);
  assert.deepEqual((await decisionResponse.json()).data, { id: 11, status: "REJECTED" });
  assert.equal(invalidResponse.status, 400);
  assert.equal(unauthorized.status, 401);
  assert.deepEqual(calls, [["list", 42, 7], ["decide", 42, 7, 11, false, "cancel", null]]);
});

test("send_email approval binds exact content, executes that request once and rejects duplicate confirmations", async () => {
  const { AgentContentToolsService } = await import("../.test-build/services/agent-content-tools-service.js");
  const calls = [];
  const contentTools = new AgentContentToolsService({
    async sendEmail(...args) {
      calls.push(args);
      return { data: { ok: true, deliveryStatus: "ACCEPTED", email: { id: 21, ...args[1] } },
        answer: "本次邮件已由邮件服务接受；尚未确认送达收件箱。" };
    },
  });
  const { service, state } = createHarness({ contentTools });
  const input = { recipientEmail: "owner@example.com", subject: "问候", message: "你在干嘛" };
  await service.requestContentMutation(42, 7, 3, "send_email", input);
  input.message = "later edit must not change the approved mail";
  assert.equal(calls.length, 0);
  assert.equal(state.pending.toolName, "send_email");
  assert.equal(JSON.parse(state.pending.argumentsJson).message, "你在干嘛");
  await service.decide(42, 7, 11, true, null);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [42, { recipientEmail: "owner@example.com", subject: "问候", message: "你在干嘛" }, state.pending.invocationId]);
  assert.equal(state.completed[0][4].email.message, "你在干嘛");
  assert.match(state.finished[0][3], /尚未确认送达/);
  await assert.rejects(service.decide(42, 7, 11, true, null), error => error.status === 409);
  assert.equal(calls.length, 1);
});

test("rejected or cross-owner email approval never sends", async () => {
  let sends = 0;
  const { service } = createHarness({ contentTools: { async executeApprovedMutation() { sends++; } } });
  await service.requestContentMutation(42, 7, 3, "send_email", {
    recipientEmail: "owner@example.com", subject: "问候", message: "你在干嘛",
  });
  await assert.rejects(service.decide(99, 7, 11, true, null), error => error.status === 404);
  await service.decide(42, 7, 11, false, null);
  assert.equal(sends, 0);
});

test("transient immediate-mail response retries only the exact approved invocation", async () => {
  const calls = [];
  const { service, state } = createHarness({ contentTools: { async executeApprovedMutation(...args) {
    calls.push(args);
    if (calls.length === 1) throw new AgentContentToolsError(503, "response lost");
    return { data: { ok: false, deliveryStatus: "UNKNOWN", email: { id: 21, message: "你在干嘛" } },
      answer: "本次邮件投递未能确认，系统已停止自动重发。" };
  } } });
  await service.requestContentMutation(42, 7, 3, "send_email", {
    recipientEmail: "owner@example.com", subject: "问候", message: "你在干嘛",
  });
  await service.decide(42, 7, 11, true, null);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(state.completed[0][4].deliveryStatus, "UNKNOWN");
  assert.equal(state.completed[0][5], "UNKNOWN");
  assert.match(state.finished[0][3], /未能确认/);
});

test("publisher approval supports wechat_mp draft synchronization with readable Chinese summary", async () => {
  const published = { platform: "wechat_mp", externalId: "draft-media-77", url: "https://mp.weixin.qq.com/" };
  const { service, state } = createHarness({ syncResult: published });
  const requested = await service.requestPublishPost(42, 7, 3, { platform: "wechat_mp", postId: 77 });
  assert.equal(requested.approval.summary.reason, "将文章 #77同步到 微信公众号草稿箱，可能公开内容并触发平台操作");
  await service.decide(42, 7, 11, true, null);
  assert.deepEqual(state.syncs, [[42, 77, "wechat_mp"]]);
  assert.match(state.finished[0][3], /文章已同步到 微信公众号草稿箱/);
});

test("publisher approval includes resolved article title and postId in summary when contentTools resolves post", async () => {
  const { service } = createHarness({
    contentTools: {
      async getPostSummary(userId, postId) {
        assert.equal(userId, 42);
        assert.equal(postId, 135);
        return { id: 135, title: "你下班了，AI还在上班 | 极简图文净版", status: "draft", hasCover: true };
      },
    },
  });
  const requested = await service.requestPublishPost(42, 7, 3, { platform: "wechat_mp", postId: 135, force: true });
  assert.equal(requested.approval.summary.postTitle, "你下班了，AI还在上班 | 极简图文净版");
  assert.equal(
    requested.approval.summary.reason,
    "用《你下班了，AI还在上班 | 极简图文净版》（#135）的最新内容与封面更新已同步到 微信公众号草稿箱的草稿（原地覆盖；旧草稿已删除则新建）",
  );
});

test("publisher approval supports local-connector platforms (e.g. douyin) without calling cloud Content sync", async () => {
  const { service, state } = createHarness();
  const requested = await service.requestPublishPost(42, 7, 3, { platform: "douyin", postId: 88 });
  assert.equal(requested.approval.summary.deliveryTrack, "local_connector");
  assert.match(requested.approval.summary.reason, /抖音草稿箱/);

  await service.decide(42, 7, 11, true, null, null, {
    ok: true,
    deliveryMode: "api_draft",
    url: "https://creator.douyin.com/creator-micro/content/manage",
  });
  assert.equal(state.syncs.length, 0);
  assert.equal(state.completed[0][4].platform, "douyin");
  assert.equal(state.completed[0][4].deliveryTrack, "local_connector");
  assert.match(state.finished[0][3], /浏览器扩展投递到 抖音草稿箱/);
});

test("publisher approval preserves actionable pre-side-effect WeChat errors (outcomeUnknown=false) and runs post-approval continuation", async () => {
  const whitelistError = new AgentPublicationError(
    409,
    "微信 API IP 白名单未放行当前出口 IP 104.21.8.9，请前往公众号后台添加白名单后重试",
    false,
  );
  const { service, state } = createHarness({ syncError: whitelistError });
  const continuations = [];
  service.setContinuationRunner(async (input) => {
    continuations.push(input);
  });

  await service.requestPublishPost(42, 7, 3, { platform: "wechat_mp", postId: 135 });
  const decided = await service.decide(42, 7, 11, true, null);
  assert.equal(decided.status, "APPROVED");
  assert.equal(state.failed.length, 1);
  assert.match(state.failed[0][4], /IP 白名单未放行/);
  assert.doesNotMatch(state.failed[0][4], /暂时无法确认/);
  assert.equal(continuations.length, 1);
  assert.equal(continuations[0].toolName, "publish_post");
  assert.equal(continuations[0].result.ok, false);
  assert.equal(continuations[0].result.outcomeUnknown, false);
  assert.match(continuations[0].defaultAnswer, /IP 白名单未放行/);
});

test("approval decision returns APPROVED immediately when scheduleBackground is provided and runs publish asynchronously", async () => {
  const { service, state } = createHarness({ syncResult: { platform: "wechat_mp", externalId: "media-1", url: null, draftAction: "updated" } });
  const backgroundTasks = [];
  await service.requestPublishPost(42, 7, 3, { platform: "wechat_mp", postId: 142, force: true });
  const decided = await service.decide(42, 7, 11, true, null, null, null, (work) => {
    backgroundTasks.push(work);
  });
  assert.equal(decided.status, "APPROVED");
  assert.equal(backgroundTasks.length, 1);
  await Promise.all(backgroundTasks);
  assert.equal(state.syncs.length, 1);
  assert.equal(state.completed.length, 1);
  assert.equal(state.finished.length, 1);
});

test("deterministic publish failure exposes scoped retry callback while unknown outcomes disable retry", async () => {
  const deterministicError = new AgentPublicationError(400, "封面图地址无效", false);
  const h1 = createHarness({ syncError: deterministicError });
  const c1 = [];
  h1.service.setContinuationRunner(async (input) => { c1.push(input); return true; });
  await h1.service.requestPublishPost(42, 7, 3, { platform: "wechat_mp", postId: 142, force: true });
  await h1.service.decide(42, 7, 11, true, null);
  assert.equal(c1.length, 1);
  assert.deepEqual(c1[0].approvedScope, { postId: 142, platform: "wechat_mp", force: true });
  assert.equal(typeof c1[0].retryApprovedPublish, "function");

  const unknownError = new AgentPublicationError(504, "上游超时", true);
  const h2 = createHarness({ syncError: unknownError });
  const c2 = [];
  h2.service.setContinuationRunner(async (input) => { c2.push(input); return true; });
  await h2.service.requestPublishPost(42, 7, 3, { platform: "wechat_mp", postId: 142, force: true });
  await h2.service.decide(42, 7, 11, true, null);
  assert.equal(c2.length, 1);
  assert.equal(c2[0].approvedScope, undefined);
  assert.equal(c2[0].retryApprovedPublish, undefined);
});