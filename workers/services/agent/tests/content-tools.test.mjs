import assert from "node:assert/strict";
import test from "node:test";
import { ContentAgentToolsMapper } from "../.test-build/mappers/content-agent-tools-mapper.js";
import { AgentContentToolsService } from "../.test-build/services/agent-content-tools-service.js";

function mapperWith(respond) {
  const calls = [];
  const mapper = new ContentAgentToolsMapper({
    CONTENT_AUTOMATION_SERVICE_URL: "https://content.example/base",
    CONTENT_AUTOMATION_SERVICE_TOKEN: "internal-secret",
    CONTENT_AUTOMATION_SERVICE: { async fetch(request) {
      calls.push(request);
      return Response.json(await respond(new URL(request.url), request));
    } },
  });
  return { mapper, calls };
}

test("Agent Content tools query owner-projected posts across lifecycle states and filter sync status", async () => {
  const { mapper, calls } = mapperWith((url) => {
    const status = Number(url.searchParams.get("status"));
    const row = status === 0
      ? { id: 1, title: "Draft", status: 0, csdnSynced: false, juejinSynced: false, tags: [] }
      : status === 1
        ? { id: 2, title: "Published", status: 1, csdnSynced: true, juejinSynced: false, tags: ["d1"] }
        : { id: 3, title: "Trashed", status: -1, csdnSynced: false, juejinSynced: false, tags: [] };
    return { code: 200, data: { records: [row], hasMore: false, total: 1 } };
  });
  const result = await mapper.queryPosts(42, { csdnSynced: false, limit: 10 });
  assert.deepEqual(result.data.posts.map((post) => post.id), [3, 1]);
  assert.equal(result.data.total, 2);
  assert.match(result.answer, /Draft/);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((request) => request.headers.get("x-user-id") === "42"));
  assert.ok(calls.every((request) => request.headers.get("x-dinqor-service-token") === "internal-secret"));
});

test("Agent Content tools query plans and reminders through the protected HTTPS service contract", async () => {
  const { mapper, calls } = mapperWith((url) => url.pathname === "/api/blog-plans"
    ? { code: 200, data: { records: [
      { id: 8, topic: "D1 migration", status: "ACTIVE", nextRunAt: "2026-10-11T09:00:00Z", triggerTimes: ["09:00"] },
      { id: 9, topic: "Paused", status: "PAUSED" },
    ], hasMore: false } }
    : { code: 200, data: { records: [
      { id: 4, recipientEmail: "owner@example.com", subject: "Weekly report", status: "PENDING", scheduledAt: "2026-10-12T01:00:00Z" },
    ], hasMore: false } });
  const service = new AgentContentToolsService(mapper);
  const plans = await service.execute(42, "query_plans", { status: "ACTIVE" });
  const reminders = await service.execute(42, "query_email_reminders", { status: "PENDING", search: "report" });
  assert.equal(plans.data.total, 1);
  assert.match(plans.answer, /D1 migration/);
  assert.equal(reminders.data.total, 1);
  assert.match(reminders.answer, /owner@example.com/);
  assert.equal(calls.length, 2);
});

test("Agent query_unsynced_posts defaults to Juejin and never returns another owner’s rows", async () => {
  const { mapper } = mapperWith((url) => {
    const status = Number(url.searchParams.get("status"));
    const row = { id: status + 10, title: `Status ${status}`, status, juejinSynced: false, csdnSynced: false, tags: [] };
    return { code: 200, data: { records: [row], hasMore: false } };
  });
  const result = await mapper.queryUnsyncedPosts(42, {});
  assert.equal(result.data.platform, "juejin");
  assert.equal(result.data.total, 3);
  assert.match(result.answer, /掘金未同步文章共 3 篇/);
});

test("Content tool creation requests carry owner, service authentication, and stable idempotency keys", async () => {
  const received = [];
  const { mapper } = mapperWith(async (url, request) => {
    received.push({ url, method: request.method, body: request.method === "GET" || request.method === "DELETE"
      ? null : await request.clone().json(),
      owner: request.headers.get("x-user-id"), token: request.headers.get("x-dinqor-service-token") });
    return { code: 200, data: url.pathname === "/api/blog-plans"
      ? { id: 18, topic: "D1 的正确用法", status: "ACTIVE" }
      : { id: 19, recipientEmail: "owner@example.com", subject: "周报", status: "PENDING" } };
  });
  const plan = await mapper.createPlan(42, { topic: "D1 的正确用法", triggerTime: "09:30" }, "agent-plan-abc");
  const reminder = await mapper.createEmailReminder(42, {
    recipientEmail: "owner@example.com", subject: "周报", message: "汇总本周进度", scheduledAt: "2026-10-12T09:00:00+08:00",
  }, "agent-mail-abc");

  assert.match(plan.answer, /D1 的正确用法/);
  assert.match(reminder.answer, /owner@example.com/);
  assert.deepEqual(received.map((item) => [item.method, item.owner, item.token]), [
    ["POST", "42", "internal-secret"], ["POST", "42", "internal-secret"],
  ]);
  assert.equal(received[0].body.clientRequestId, "agent-plan-abc");
  assert.deepEqual(received[0].body.triggerTimes, ["09:30"]);
  assert.equal(received[1].body.clientRequestId, "agent-mail-abc");
});

test("Content tools keep status/edit operations owner-scoped and map deletion through DELETE", async () => {
  const received = [];
  const { mapper } = mapperWith(async (url, request) => {
    received.push({ path: url.pathname, method: request.method,
      body: request.method === "GET" || request.method === "DELETE" ? null : await request.clone().json(),
      owner: request.headers.get("x-user-id") });
    return { code: 200, data: request.method === "DELETE" ? null : { id: 8, status: "PAUSED" } };
  });

  await mapper.updatePlan(42, { planId: 8, action: "PAUSE" });
  await mapper.updatePlan(42, { planId: 8, action: "EDIT", topic: "New topic", syncCsdn: false });
  await mapper.updateEmailReminder(42, { taskId: 12, action: "DELETE" });

  assert.deepEqual(received, [
    { path: "/api/blog-plans/8/status", method: "PATCH", body: { action: "PAUSED" }, owner: "42" },
    { path: "/api/blog-plans/8", method: "PATCH", body: { topic: "New topic", syncCsdn: false }, owner: "42" },
    { path: "/api/email-reminders/12", method: "DELETE", body: null, owner: "42" },
  ]);
});

test("send_email requires approval and forwards only this request with stable identity", async () => {
  const input = { recipientEmail: "owner@example.com", subject: "问候", message: "你在干嘛" };
  const { mapper, calls } = mapperWith(async (url, request) => {
    assert.equal(url.pathname, "/internal/content-automation/mail/send");
    assert.equal(request.method, "POST");
    const body = await request.json();
    assert.deepEqual(body, { ...input, clientRequestId: "approved-mail" });
    return { code: 200, data: { ...body, id: 19, deliveryMode: "IMMEDIATE", status: "SENT" } };
  });
  const service = new AgentContentToolsService(mapper);
  await assert.rejects(service.execute(42, "send_email", input), error => error.status === 409);
  await assert.rejects(service.executeApprovedMutation(42, "send_email", input, ""), error => error.status === 400);
  assert.equal(calls.length, 0);
  const result = await service.executeApprovedMutation(42, "send_email", input, "approved-mail");
  assert.equal(result.data.deliveryStatus, "ACCEPTED");
  assert.equal(result.data.email.clientRequestId, "approved-mail");
  assert.match(result.answer, /尚未确认送达/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.get("x-user-id"), "42");
  assert.equal(calls[0].headers.get("x-dinqor-service-token"), "internal-secret");
});

test("send_email validates before approval and never treats old reminder records as a new result", async () => {
  const input = { recipientEmail: "owner@example.com", subject: "问候", message: "你在干嘛" };
  for (const bad of [{ recipientEmail: "not-an-email" }, { message: "" }, { subject: "Hello\r\nBcc: x" },
    { scheduledAt: "2026-07-24T10:30:00Z" }, { userId: 99 }, { contentType: "SCRIPT" }]) {
    assert.throws(() => AgentContentToolsService.validateMutationArguments("send_email", { ...input, ...bad }));
  }
  for (const changed of [{ clientRequestId: "old-mail", subject: "记得下班", message: "旧邮件" },
    { recipientEmail: "other@example.com" }, { message: "旧邮件" }, { deliveryMode: "SCHEDULED" }]) {
    const { mapper } = mapperWith(() => ({ code: 200, data: {
      ...input, id: 3, clientRequestId: "approved-mail", deliveryMode: "IMMEDIATE", status: "SENT", ...changed,
    } }));
    await assert.rejects(mapper.sendEmail(42, input, "approved-mail"), error => error.status === 503);
  }
});

test("send_email maps queued, sending and failed delivery honestly", async () => {
  const input = { recipientEmail: "owner@example.com", subject: "问候", message: "你在干嘛" };
  for (const [status, expected] of [["PENDING", "QUEUED"], ["SENDING", "SENDING"], ["FAILED", "UNKNOWN"]]) {
    const { mapper } = mapperWith(() => ({ code: 200, data: {
      ...input, id: 3, clientRequestId: "approved-mail", deliveryMode: "IMMEDIATE", status,
    } }));
    const result = await mapper.sendEmail(42, input, "approved-mail");
    assert.equal(result.data.deliveryStatus, expected);
    assert.equal(result.data.ok, status !== "FAILED");
    assert.doesNotMatch(result.answer, /本次邮件已由邮件服务接受/);
  }
});

test("Agent query_unsynced_posts and schedule_plan support wechat_mp sync flags", async () => {
  const received = [];
  const { mapper } = mapperWith(async (url, request) => {
    if (request.method === "POST") {
      received.push(await request.clone().json());
      return { code: 200, data: { id: 29, topic: "公众号专题", status: "ACTIVE", syncWechatMp: true } };
    }
    const status = Number(url.searchParams.get("status"));
    const row = {
      id: status + 20,
      title: `Wechat ${status}`,
      status,
      juejinSynced: true,
      csdnSynced: true,
      wechatMpSynced: status === 1,
      tags: [],
    };
    return { code: 200, data: { records: [row], hasMore: false } };
  });
  const unsynced = await mapper.queryUnsyncedPosts(42, { platform: "wechat_mp" });
  assert.equal(unsynced.data.platform, "wechat_mp");
  assert.equal(unsynced.data.total, 2);
  assert.match(unsynced.answer, /微信公众号草稿箱未同步文章共 2 篇/);

  const service = new AgentContentToolsService(mapper);
  assert.equal(AgentContentToolsService.needsApproval("update_plan", { planId: 8, action: "EDIT", syncWechatMp: true }), true);
  await service.executeApprovedMutation(42, "schedule_plan", { topic: "公众号专题", syncWechatMp: true }, "plan-wechat-1");
  assert.equal(received[0].syncWechatMp, true);
});

test("Agent query_platform_connections reports WeChat MP binding mode and account type cleanly", async () => {
  const { mapper, calls } = mapperWith((url) => {
    assert.equal(url.pathname, "/internal/agent/platform-connections");
    return {
      code: 200,
      data: {
        csdn: { status: "NOT_AUTHORIZED", nickname: null },
        juejin: { status: "AUTHORIZED", nickname: "掘金作者" },
        wechat_mp: {
          status: "AUTHORIZED",
          configured: true,
          accountNickname: "因可-DinQor",
          accountType: "personal",
          publishAction: "draft",
          integrationMode: "publish_only",
          aiReplyEnabled: false,
        },
      },
    };
  });
  const service = new AgentContentToolsService(mapper);
  const result = await service.execute(42, "query_platform_connections", {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.get("x-user-id"), "42");
  assert.match(result.answer, /微信公众号：已连接（有效）（因可-DinQor）｜个人订阅号｜默认动作：同步至草稿箱/);
  assert.match(result.answer, /掘金：已连接（有效）（掘金作者）/);
  assert.match(result.answer, /CSDN：未连接/);
});

test("Agent get_blog_post, update_blog_draft, and query_media_assets operate owner-scoped without creating duplicate drafts", async () => {
  const received = [];
  const { mapper } = mapperWith(async (url, request) => {
    received.push({
      path: url.pathname,
      search: url.search,
      method: request.method,
      owner: request.headers.get("x-user-id"),
      body: request.method === "PUT" ? await request.clone().json() : null,
    });
    if (url.pathname === "/api/blog/posts/mine/140" && request.method === "GET") {
      return {
        code: 200,
        data: {
          id: 140,
          title: "原草稿标题", bodyVersion: "a".repeat(32), offset: 0, nextOffset: null, totalChars: 80,
          summary: "原摘要",
          content: "## 01 | 第一节\n\n![配图](https://api.dinqor.cn/api/public/blog/media/42/2026/12/a.png)",
          category: "ai",
          coverImage: "https://api.dinqor.cn/api/public/blog/media/42/2026/12/cover.png",
          tags: ["AI", "职场"],
          status: 0,
        },
      };
    }
    if (url.pathname === "/api/blog/posts/140" && request.method === "PUT") {
      return {
        code: 200,
        data: {
          id: 140,
          title: "更新后标题", bodyEditApplied: 1,
          summary: "更新摘要",
          category: "ai",
          coverImage: "https://api.dinqor.cn/api/public/blog/media/42/2026/12/cover.png",
          tags: ["AI", "专栏"],
          status: 0,
        },
      };
    }
    if (url.pathname === "/api/blog/media/images/agent") {
      return {
        code: 200,
        data: {
          total: 2,
          records: [
            {
              id: 247,
              title: "场景反差图",
              prompt: "深夜工位与云端智能体",
              url: "https://dinqor.oss-cn-beijing.aliyuncs.com/photos/agent/42/2026/12/b.png?x-oss-signature=temp",
              publicUrl: "https://api.dinqor.cn/api/public/blog/media/42/2026/12/a.png",
              contentType: "image/png",
              width: 1536,
              height: 864,
              createdAt: "2026-12-08T10:00:00Z",
            },
            {
              id: 246,
              title: "其他流程图",
              prompt: "架构对比",
              url: "https://dinqor.oss-cn-beijing.aliyuncs.com/photos/agent/42/2026/12/c.png?x-oss-signature=temp",
              publicUrl: "https://api.dinqor.cn/api/public/blog/media/42/2026/12/c.png",
              contentType: "image/png",
              width: 1536,
              height: 864,
              createdAt: "2026-12-08T09:50:00Z",
            },
          ],
        },
      };
    }
    assert.fail(`Unexpected endpoint: ${request.method} ${url.pathname}`);
  });

  const service = new AgentContentToolsService(mapper);
  assert.equal(AgentContentToolsService.needsApproval("update_blog_draft", { postId: 140, title: "更新后标题" }), false);
  assert.throws(() => AgentContentToolsService.validateMutationArguments("update_blog_draft", { postId: 140 }));

  const loaded = await service.execute(42, "get_blog_post", { postId: 140 });
  assert.equal(loaded.data.draft.id, 140);
  assert.match(loaded.data.draft.content, /第一节/);

  const updated = await service.execute(42, "update_blog_draft", {
    postId: 140,
    title: "更新后标题",
    bodyVersion: loaded.data.draft.bodyVersion, before: "## 01 | 第一节", after: "## 01 | 更新后正文",
    tags: ["AI", "专栏"],
  });
  assert.equal(updated.data.draft.id, 140);
  assert.equal(received[1].body.content, undefined);
  assert.deepEqual(received[1].body.bodyEdit, { version: 1, bodyVersion: "a".repeat(32), before: "## 01 | 第一节", after: "## 01 | 更新后正文" });
  assert.match(updated.answer, /博客草稿已原地更新：更新后标题（文章 #140）/);

  const media = await service.execute(42, "query_media_assets", { scope: "agent_generated", keyword: "反差", limit: 5 });
  assert.equal(media.data.total, 1);
  assert.equal(media.data.assets[0].assetId, 247);
  assert.equal(media.data.assets[0].url, "https://api.dinqor.cn/api/public/blog/media/42/2026/12/a.png");
  assert.deepEqual(received.map((r) => [r.method, r.path, r.owner]), [
    ["GET", "/api/blog/posts/mine/140", "42"],
    ["PUT", "/api/blog/posts/140", "42"],
    ["GET", "/api/blog/media/images/agent", "42"],
  ]);
});
