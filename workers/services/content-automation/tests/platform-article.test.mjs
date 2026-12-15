import assert from "node:assert/strict";
import test from "node:test";
import { handleBlogManagementRequest } from "../.test-build/controllers/blog-management-controller.js";
import { BlogManagementService } from "../.test-build/services/blog-management-service.js";
import { PlatformArticleService } from "../.test-build/services/platform-article-service.js";

import { PlatformIntegrationPublicationMapper } from "../.test-build/mappers/platform-integration-publication-mapper.js";

test("the WeChat list contract preserves format and only reports known positive picture counts", async () => {
  const mapper = new PlatformIntegrationPublicationMapper({PLATFORM_INTEGRATION_SERVICE_URL:"https://platform.test",
    PLATFORM_INTEGRATION_SERVICE_TOKEN:"fixture", PLATFORM_INTEGRATION_SERVICE:{fetch:async()=>Response.json({records:[
      article({articleType:"newspic",imageCount:6}), article({articleType:"news",imageCount:5}),article({articleType:"mixed",imageCount:-2}),
    ]})}});
  const page=await mapper.listArticles({userId:42,platform:"wechat_mp",kind:"draft",cursor:"",size:20});
  assert.deepEqual(page.records.map(r=>[r.articleType,r.imageCount]),[["newspic",6],["news",undefined],["mixed",undefined]]);
});

function article(overrides = {}) {
  return {
    externalId: "9001",
    title: "Synced elsewhere",
    url: "https://blog.csdn.net/alice/article/details/9001",
    kind: "published",
    status: "已发布",
    publishedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function setup({ records = [], synced = new Map(), page = {}, removeError = null } = {}) {
  const calls = [];
  const platform = {
    async listArticles(input) {
      calls.push(input);
      return { records, cursor: page.cursor ?? null, hasMore: page.hasMore ?? false };
    },
    async removeArticle(input) {
      calls.push({ remove: input });
      if (removeError) throw removeError;
      return { platform: input.platform, externalId: input.externalId };
    },
  };
  const repository = {
    async syncedExternalIds(userId, name) {
      calls.push({ syncedFor: { userId, platform: name } });
      return synced;
    },
  };
  return { calls, service: new PlatformArticleService(repository, platform) };
}

function managementService() {
  return new BlogManagementService({
    async listMine() { throw new Error("unexpected local listing"); },
    async categoryExists() { return true; },
    async findMine() { return null; },
  }, { async read() { return null; } });
}

test("platform listing marks articles this site synced and leaves the rest unmarked", async () => {
  const { service } = setup({
    records: [article(), article({ externalId: "9002", title: "Not ours", url: null })],
    synced: new Map([["9001", 142]]),
  });
  const page = await service.list(42, "csdn", "published", "1", 20);
  assert.equal(page.platform, "csdn");
  assert.deepEqual(page.records.map((item) => item.postId), [142, null]);
  assert.equal(page.records[0].title, "Synced elsewhere");
  assert.equal(page.records[1].url, null);
});

test("platform listing clamps an oversized page size and forwards the cursor", async () => {
  const { service, calls } = setup({ page: { cursor: "3", hasMore: true } });
  const page = await service.list(42, "csdn", "published", "2", 500);
  assert.equal(calls[0].size, 50);
  assert.equal(calls[0].cursor, "2");
  assert.equal(page.cursor, "3");
  assert.equal(page.hasMore, true);
});

test("platform listing asks for drafts when requested", async () => {
  const { service, calls } = setup();
  await service.list(42, "juejin", "draft", "", 20);
  assert.equal(calls[0].kind, "draft");
  assert.equal(calls[0].platform, "juejin");
});

test("the article list endpoint switches to the platform when asked", async () => {
  const { service } = setup({ records: [article()], synced: new Map([["9001", 142]]) });
  const response = await handleBlogManagementRequest(
    new Request("http://local/api/blog/posts/mine?platform=csdn&size=20", { headers: { "x-user-id": "42" } }),
    managementService(),
    service,
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.data.platform, "csdn");
  assert.equal(body.data.records.length, 1);
  assert.equal(body.data.records[0].postId, 142);
});

test("the article list endpoint rejects a platform it cannot list", async () => {
  const { service } = setup();
  const response = await handleBlogManagementRequest(
    new Request("http://local/api/blog/posts/mine?platform=zhihu", { headers: { "x-user-id": "42" } }),
    managementService(),
    service,
  );
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.message, "不支持的平台");
});

test("the article list endpoint defaults the WeChat source to the draft box", async () => {
  const { service, calls } = setup({
    records: [article({ externalId: "media-1", kind: "draft", status: "草稿箱", url: null })],
    synced: new Map([["media-1", 88]]),
  });
  const response = await handleBlogManagementRequest(
    new Request("http://local/api/blog/posts/mine?platform=wechat_mp", { headers: { "x-user-id": "42" } }),
    managementService(),
    service,
  );
  assert.equal(response.status, 200);
  // 不指定 kind 时公众号看草稿箱，掘金看已发布。
  assert.equal(calls[0].kind, "draft");
  assert.equal(calls[0].platform, "wechat_mp");
  const body = await response.json();
  assert.equal(body.data.platform, "wechat_mp");
  assert.equal(body.data.records[0].postId, 88);
  assert.equal(body.data.records[0].url, null);
});

test("the article list endpoint reads the WeChat published list when asked", async () => {
  const { service, calls } = setup({
    records: [article({
      externalId: "1000000123",
      kind: "published",
      status: "已发布",
      url: "https://mp.weixin.qq.com/s/abc",
    })],
  });
  const response = await handleBlogManagementRequest(
    new Request("http://local/api/blog/posts/mine?platform=wechat_mp&kind=published", { headers: { "x-user-id": "42" } }),
    managementService(),
    service,
  );
  assert.equal(response.status, 200);
  assert.equal(calls[0].kind, "published");
  assert.equal(calls[0].platform, "wechat_mp");
  const body = await response.json();
  assert.equal(body.data.records[0].url, "https://mp.weixin.qq.com/s/abc");
});

test("the article list endpoint still lists local posts without a platform", async () => {
  const { service, calls } = setup();
  const repository = {
    async listMine() {
      return { records: [], total: 0, current: 1, size: 10, pages: 0, hasMore: false };
    },
  };
  const local = new BlogManagementService(repository, { async read() { return null; } });
  const response = await handleBlogManagementRequest(
    new Request("http://local/api/blog/posts/mine?page=1&size=10", { headers: { "x-user-id": "42" } }),
    local,
    service,
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.data.platform, undefined);
  assert.equal(calls.length, 0);
});

test("deleting a platform article goes by platform id, not by a local post", async () => {
  const { service, calls } = setup();
  const response = await handleBlogManagementRequest(
    new Request("http://local/api/blog/posts/mine/juejin/articles?externalId=7717605446487769130&kind=draft", {
      method: "DELETE",
      headers: { "x-user-id": "42" },
    }),
    managementService(),
    service,
  );
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, {
    platform: "juejin", externalId: "7717605446487769130",
  });
  assert.deepEqual(calls, [{
    remove: { userId: 42, platform: "juejin", externalId: "7717605446487769130", kind: "draft" },
  }]);
});

test("WeChat deletion is refused here instead of pretending the article is gone", async () => {
  const { service, calls } = setup();
  const response = await handleBlogManagementRequest(
    new Request("http://local/api/blog/posts/mine/wechat_mp/articles?externalId=media-1", {
      method: "DELETE",
      headers: { "x-user-id": "42" },
    }),
    managementService(),
    service,
  );
  assert.equal(response.status, 400);
  assert.match((await response.json()).message, /公众号不支持/);
  assert.equal(calls.length, 0);
});

test("deleting without an external id is rejected before any platform call", async () => {
  const { service, calls } = setup();
  const response = await handleBlogManagementRequest(
    new Request("http://local/api/blog/posts/mine/csdn/articles", {
      method: "DELETE",
      headers: { "x-user-id": "42" },
    }),
    managementService(),
    service,
  );
  assert.equal(response.status, 400);
  assert.equal(calls.length, 0);
});

test("a platform rejection keeps its own status instead of collapsing into 503", async () => {
  const { PlatformPublicationError } = await import("../.test-build/mappers/platform-integration-publication-mapper.js");
  const { service } = setup({ removeError: new PlatformPublicationError(409, "CSDN 授权已失效，请重新授权") });
  const response = await handleBlogManagementRequest(
    new Request("http://local/api/blog/posts/mine/csdn/articles?externalId=172237936", {
      method: "DELETE",
      headers: { "x-user-id": "42" },
    }),
    managementService(),
    service,
  );
  assert.equal(response.status, 409);
  assert.match((await response.json()).message, /重新授权/);
});
