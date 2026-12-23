import assert from "node:assert/strict";
import test from "node:test";
import { handlePlatformBlogSyncRequest } from "../.test-build/controllers/platform-blog-sync-controller.js";
import { ContentBlogPublicationMapper } from "../.test-build/mappers/content-blog-publication-mapper.js";
import { PlatformBlogSyncService } from "../.test-build/services/platform-blog-sync-service.js";

function request(path, { method = "POST", userId = "42", body } = {}) {
  return new Request(`https://platform.example.test${path}`, {
    method,
    headers: { ...(userId ? { "x-user-id": userId } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("public CSDN and Juejin sync routes use the Gateway owner and Content publication ledger", async () => {
  const calls = [];
  const service = new PlatformBlogSyncService({
    async sync(input) { calls.push(input); return { platform: input.platform, externalId: "vendor-81", url: null }; },
  });
  const unauthorized = await handlePlatformBlogSyncRequest(request("/api/blog/posts/81/sync/csdn", { userId: null }), service);
  assert.equal(unauthorized.status, 401);

  const csdn = await handlePlatformBlogSyncRequest(request("/api/blog/posts/81/sync/csdn"), service);
  assert.equal(csdn.status, 200);
  assert.deepEqual((await csdn.json()).data, { platform: "csdn", externalId: "vendor-81", url: null });
  assert.deepEqual(calls[0], { userId: 42, postId: 81, platform: "csdn" });

  const juejin = await handlePlatformBlogSyncRequest(request("/api/blog/posts/81/sync/juejin", {
    body: { juejinCategoryId: "6809637767543259144", juejinTagIds: ["6809640407484334093"] },
  }), service);
  assert.equal(juejin.status, 200);
  // 字段名必须是 service 认识的那两个；曾经这里回的是 categoryId/tagIds，掘金分类和标签一直是空的。
  assert.deepEqual(calls[1], {
    userId: 42, postId: 81, platform: "juejin",
    juejinCategoryId: "6809637767543259144", juejinTagIds: ["6809640407484334093"],
  });

  const malformed = await handlePlatformBlogSyncRequest(request("/api/blog/posts/81/sync/juejin", {
    body: { juejinTagIds: [1] },
  }), service);
  assert.equal(malformed.status, 400);
  assert.equal(calls.length, 2);
});

test("public sync forwards the delivery and force chosen in the modal", async () => {
  const calls = [];
  const service = new PlatformBlogSyncService({
    async sync(input) {
      calls.push(input);
      return { platform: input.platform, externalId: "draft-9", url: null, delivery: "draft" };
    },
  });
  for (const platform of ["csdn", "juejin", "wechat_mp"]) {
    const response = await handlePlatformBlogSyncRequest(request(`/api/blog/posts/81/sync/${platform}`, {
      body: { delivery: "draft", force: true, includeSourceLink: true },
    }), service);
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.data.delivery, "draft");
  }
  assert.deepEqual(calls.map((call) => call.includeSourceLink), [true, true, undefined]);
  // 三个平台都要带，不能只对掘金解析 body。
  assert.deepEqual(calls.map((call) => [call.platform, call.delivery, call.force]), [
    ["csdn", "draft", true],
    ["juejin", "draft", true],
    ["wechat_mp", "draft", true],
  ]);

  const badDelivery = await handlePlatformBlogSyncRequest(request("/api/blog/posts/81/sync/csdn", {
    body: { delivery: "scheduled" },
  }), service);
  assert.equal(badDelivery.status, 400);
  const badForce = await handlePlatformBlogSyncRequest(request("/api/blog/posts/81/sync/csdn", {
    body: { force: "yes" },
  }), service);
  assert.equal(badForce.status, 400);
  assert.equal(calls.length, 3);
});

test("Content publication mapper protects the cross-account route and validates provider results", async () => {
  const requests = [];
  const env = {
    CONTENT_AUTOMATION_SERVICE_URL: "https://content.example.test/base",
    CONTENT_AUTOMATION_SERVICE_TOKEN: "private-content-token",
  };
  const mapper = new ContentBlogPublicationMapper(env, async (url, init) => {
    requests.push({ url, init });
    return Response.json({ platform: "juejin", externalId: "provider-81", url: "https://juejin.cn/post/81" });
  });
  const result = await mapper.sync({
    userId: 42, postId: 81, platform: "juejin",
    juejinCategoryId: "6809637767543259144", juejinTagIds: ["6809640407484334093"],
  });
  assert.deepEqual(result, { platform: "juejin", externalId: "provider-81", url: "https://juejin.cn/post/81" });
  assert.equal(requests[0].url.href, "https://content.example.test/internal/agent/publications/81/sync/juejin");
  assert.equal(new Headers(requests[0].init.headers).get("x-dinqor-service-token"), "private-content-token");
  assert.deepEqual(JSON.parse(requests[0].init.body), {
    userId: 42, postId: 81, juejinCategoryId: "6809637767543259144", juejinTagIds: ["6809640407484334093"],
  });

  const insecure = new ContentBlogPublicationMapper({
    ...env, CONTENT_AUTOMATION_SERVICE_URL: "http://content.example.test",
  }, async () => { throw new Error("must not make an insecure request"); });
  await assert.rejects(insecure.sync({ userId: 42, postId: 81, platform: "csdn" }), /HTTPS/);
});

test("Content publication mapper carries delivery and force into the ledger call", async () => {
  const requests = [];
  const env = {
    CONTENT_AUTOMATION_SERVICE_URL: "https://content.example.test",
    CONTENT_AUTOMATION_SERVICE_TOKEN: "private-content-token",
  };
  const mapper = new ContentBlogPublicationMapper(env, async (url, init) => {
    requests.push({ url, init });
    return Response.json({
      platform: "juejin", externalId: "draft-81", url: null, delivery: "draft",
    });
  });
  const result = await mapper.sync({
    userId: 42, postId: 81, platform: "juejin", delivery: "draft", force: true, includeSourceLink: true,
  });
  // 形态要从下游带回来，前端靠它判断这次落的是草稿还是已发布。
  assert.equal(result.delivery, "draft");
  assert.deepEqual(JSON.parse(requests[0].init.body), {
    userId: 42, postId: 81, delivery: "draft", force: true, includeSourceLink: true,
  });

  const plain = await new ContentBlogPublicationMapper(env, async (url, init) => {
    requests.push({ url, init });
    return Response.json({ platform: "csdn", externalId: "1", url: "https://blog.csdn.net/x/article/details/1" });
  }).sync({ userId: 42, postId: 81, platform: "csdn" });
  // 没指定形态时不能凭空补一个，否则会把平台默认值盖掉。
  assert.equal("delivery" in plain, false);
  assert.deepEqual(JSON.parse(requests[1].init.body), { userId: 42, postId: 81 });
});

test("Content ownership, cooldown, and provider failures keep their HTTP status", async () => {
  const env = {
    CONTENT_AUTOMATION_SERVICE_URL: "https://content.example.test",
    CONTENT_AUTOMATION_SERVICE_TOKEN: "private-content-token",
  };
  for (const status of [404, 409, 429]) {
    const mapper = new ContentBlogPublicationMapper(env, async () => Response.json({ message: "request rejected" }, { status }));
    await assert.rejects(
      mapper.sync({ userId: 42, postId: 81, platform: "csdn" }),
      (error) => error.status === status && error.message === "request rejected",
    );
  }
});

test("public sync preserves platform expiry without exposing internal 401 as site logout", async () => {
  const env = {
    CONTENT_AUTOMATION_SERVICE_URL: "https://content.example.test",
    CONTENT_AUTOMATION_SERVICE_TOKEN: "test-service-token",
  };
  for (const platform of ["csdn", "juejin"]) {
    for (const upstreamStatus of [409, 401]) {
      const mapper = new ContentBlogPublicationMapper(env, async () => Response.json(
        { code: upstreamStatus, message: upstreamStatus === 409 ? "平台授权已失效，请重新授权" : "Service authentication required", data: null },
        { status: upstreamStatus },
      ));
      const response = await handlePlatformBlogSyncRequest(
        request(`/api/blog/posts/81/sync/${platform}`), new PlatformBlogSyncService(mapper),
      );
      const expected = upstreamStatus === 409 ? 409 : 502;
      assert.equal(response.status, expected);
      const payload = await response.json();
      assert.equal(payload.code, expected);
      assert.match(payload.message, upstreamStatus === 409 ? /重新授权/ : /服务凭证配置/);
    }
  }
});
