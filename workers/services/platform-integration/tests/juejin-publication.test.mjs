import assert from "node:assert/strict";
import test from "node:test";
import { handleJuejinPublicationRequest } from "../.test-build/controllers/juejin-publication-controller.js";
import { JuejinCatalogMapper } from "../.test-build/mappers/juejin-catalog-mapper.js";
import { JuejinCatalogProviderError } from "../.test-build/interfaces/juejin-catalog-port.js";
import { JuejinPublicationService } from "../.test-build/services/juejin-publication-service.js";
import { PlatformCredentialError } from "../.test-build/services/platform-credential-service.js";

function requestFixture(overrides = {}) {
  return {
    userId: 42,
    postId: 301,
    post: {
      id: 301,
      title: "Worker architecture",
      summary: "",
      content: "# Introduction\nA practical article body with enough content for publishing.",
      category: "frontend",
      categoryName: "前端开发",
      coverImage: "https://cdn.example.test/cover.png",
      tags: ["typescript", "6809640407484334093", "javascript", "cloudflare"],
    },
    ...overrides,
  };
}

test("Juejin publication resolves catalog IDs, shapes its brief, and publishes a draft", async () => {
  const calls = [];
  const credentials = {
    async require(userId, platform) {
      assert.equal(userId, 42);
      assert.equal(platform, "juejin");
      return { cookie: "sessionid=abc" };
    },
  };
  const catalog = {
    async ensureFresh() {},
    async resolveCategoryId(value) { assert.equal(value, "前端开发"); return "6809637767543259144"; },
    async resolveTagId(value) { return value === "typescript" ? "tag-typescript" : null; },
  };
  const provider = {
    async searchTags(keyword, limit) {
      calls.push({ search: keyword, limit });
      return [{ id: "tag-javascript", name: "JavaScript" }];
    },
    async createDraft(credential, input) { calls.push({ credential, input }); return "draft-301"; },
    async publishDraft(credential, id) { calls.push({ publish: id }); return "article-987"; },
  };
  const service = new JuejinPublicationService(credentials, catalog, provider);
  const result = await service.publish(requestFixture());
  assert.deepEqual(result, {
    platform: "juejin", externalId: "article-987", url: "https://juejin.cn/post/article-987",
    delivery: "published",
  });
  const create = calls.find((call) => call.input);
  assert.equal(create.input.categoryId, "6809637767543259144");
  assert.deepEqual(create.input.tagIds, ["tag-typescript", "6809640407484334093", "tag-javascript"]);
  assert.equal(create.input.briefContent.length, 50);
  assert.equal(create.input.markdownContent, requestFixture().post.content);
  assert.deepEqual(calls.find((call) => call.search), { search: "javascript", limit: 8 });
  assert.deepEqual(calls.find((call) => call.publish), { publish: "draft-301" });
});

test("Juejin publication marks an expired provider session and rejects mismatched article IDs", async () => {
  let expired = false;
  const credentials = {
    async require() { return { cookie: "sessionid=abc" }; },
    async markExpired(userId, platform) { expired = userId === 42 && platform === "juejin"; },
  };
  const catalog = { async ensureFresh() {}, async resolveCategoryId() { return "1"; }, async resolveTagId() { return null; } };
  const provider = {
    async searchTags() { return []; },
    async createDraft() { throw new JuejinCatalogProviderError(true); },
    async publishDraft() { throw new Error("must not publish"); },
  };
  const service = new JuejinPublicationService(credentials, catalog, provider);
  await assert.rejects(service.publish(requestFixture()),
    (error) => error instanceof PlatformCredentialError && error.status === 409);
  assert.equal(expired, true);
  await assert.rejects(service.publish({ ...requestFixture(), post: { ...requestFixture().post, id: 302 } }),
    (error) => error instanceof PlatformCredentialError && error.status === 400);
});

test("Juejin API mapper sends legacy draft and publish payloads and keeps provider IDs lossless", async () => {
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: new URL(url), init });
    const body = calls.length === 1
      ? '{"err_no":0,"data":{"id":1234567890123456789}}'
      : '{"err_no":0,"data":{"article_id":9876543210987654321}}';
    return new Response(body, { status: 200 });
  };
  try {
    const mapper = new JuejinCatalogMapper({});
    const credential = { cookie: "sessionid=abc", csrfToken: "csrf", aid: "2608", uuid: "uuid-1" };
    const draftId = await mapper.createDraft(credential, {
      title: "Title", briefContent: "a".repeat(50), markdownContent: "# body",
      categoryId: "6809637767543259144", tagIds: ["6809640407484334093"],
      coverImage: "https://cdn.example.test/cover.png",
    });
    const articleId = await mapper.publishDraft(credential, draftId);
    assert.equal(draftId, "1234567890123456789");
    assert.equal(articleId, "9876543210987654321");
    assert.equal(calls[0].url.pathname, "/content_api/v1/article_draft/create");
    assert.equal(calls[0].url.searchParams.get("aid"), "2608");
    assert.equal(calls[0].init.headers.cookie, credential.cookie);
    assert.equal(calls[0].init.headers["x-secsdk-csrf-token"], credential.csrfToken);
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      title: "Title", brief_content: "a".repeat(50), mark_content: "# body",
      category_id: "6809637767543259144", tag_ids: ["6809640407484334093"],
      link_url: "", cover_image: JSON.stringify({ image_url: "https://cdn.example.test/cover.png" }), edit_type: 10,
      html_content: "deprecated", theme_ids: [], pics: [],
    });
    assert.equal(calls[1].url.pathname, "/content_api/v1/article/publish");
    assert.deepEqual(JSON.parse(calls[1].init.body), {
      draft_id: "1234567890123456789", sync_to_org: false, column_ids: [], theme_ids: [],
    });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("Juejin publication controller validates internal payload ownership and returns the sync result", async () => {
  const calls = [];
  const service = { async publish(value) { calls.push(value); return { platform: "juejin", externalId: "x1", url: "https://juejin.cn/post/x1" }; } };
  const path = "https://integration.test/internal/platform-integration/blog-posts/301/sync/juejin";
  const response = await handleJuejinPublicationRequest(new Request(path, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(requestFixture()),
  }), service);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { platform: "juejin", externalId: "x1", url: "https://juejin.cn/post/x1" });
  assert.equal(calls[0].userId, 42);
  assert.equal(calls[0].postId, 301);

  const mismatch = await handleJuejinPublicationRequest(new Request(path, {
    method: "POST", body: JSON.stringify({ ...requestFixture(), postId: 302 }),
  }), service);
  assert.equal(mismatch.status, 400);
  const oversized = await handleJuejinPublicationRequest(new Request(path, {
    method: "POST", headers: { "content-length": "5000000" }, body: "{}",
  }), service);
  assert.equal(oversized.status, 413);
});

test("Juejin controller hands the requested delivery to the service instead of dropping it", async () => {
  const calls = [];
  const service = {
    async publish(value) {
      calls.push(value);
      return { platform: "juejin", externalId: "d1", url: null, delivery: value.delivery };
    },
  };
  const path = "https://integration.test/internal/platform-integration/blog-posts/301/sync/juejin";
  const draft = await handleJuejinPublicationRequest(new Request(path, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...requestFixture(), delivery: "draft" }),
  }), service);
  assert.equal(draft.status, 200);
  assert.equal(calls[0].delivery, "draft");

  const invalid = await handleJuejinPublicationRequest(new Request(path, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...requestFixture(), delivery: "scheduled" }),
  }), service);
  assert.equal(invalid.status, 400);
  assert.equal(calls.length, 1);
});

test("expired Juejin catalog blocks draft creation even when catalog outages allow fallback", async () => {
  let drafts = 0;
  const service = new JuejinPublicationService(
    { async require() { return { cookie: "test-session" }; } },
    { async ensureFresh() { throw new PlatformCredentialError(409, "掘金授权已失效，请重新授权"); } },
    { async createDraft() { drafts += 1; } },
  );
  await assert.rejects(service.publish(requestFixture()), (error) => error.status === 409);
  assert.equal(drafts, 0);
});

test("Juejin removal sends the article id as a quoted int64 string", async () => {
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: new URL(url), init, body: JSON.parse(init.body) });
    return Response.json({ err_no: 0, err_msg: "success", data: true });
  };
  try {
    const mapper = new JuejinCatalogMapper({});
    // 19-digit ids exceed Number.MAX_SAFE_INTEGER, so only the string form survives the round trip.
    await mapper.removeArticle({ cookie: "sessionid=abc", aid: "2608", uuid: "uuid-1" }, "7717230298149453878", "published");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.pathname, "/content_api/v1/article/delete");
    assert.equal(calls[0].body.article_id, "7717230298149453878");
    assert.equal(typeof calls[0].body.article_id, "string");
    assert.equal(calls[0].init.headers.cookie, "sessionid=abc");
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("Juejin draft removal goes to the draft endpoint instead of reporting a false success", async () => {
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: new URL(url), body: JSON.parse(init.body) });
    return Response.json({ err_no: 0, err_msg: "success", data: true });
  };
  try {
    const mapper = new JuejinCatalogMapper({});
    // 草稿走 article/delete 时平台回成功但草稿还在，账本会被误清。
    await mapper.removeArticle({ cookie: "sessionid=abc", aid: "2608" }, "7717605446487769130", "draft");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.pathname, "/content_api/v1/article_draft/delete");
    assert.deepEqual(calls[0].body, { draft_id: "7717605446487769130" });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("Juejin removal treats an already-removed article as done", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ err_no: 404, err_msg: "内容为空", data: null });
  try {
    const mapper = new JuejinCatalogMapper({});
    await assert.doesNotReject(
      mapper.removeArticle({ cookie: "sessionid=abc", aid: "2608" }, "7717230298149453878", "published"),
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("Juejin removal keeps a real provider failure visible", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ err_no: 1002, err_msg: "文章不存在或无权操作", data: null });
  try {
    const mapper = new JuejinCatalogMapper({});
    await assert.rejects(
      mapper.removeArticle({ cookie: "sessionid=abc", aid: "2608" }, "7717230298149453878", "published"),
      /err_no 1002/,
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("Juejin controller routes a delete request to the removal path", async () => {
  const calls = [];
  const service = {
    async publish() { throw new Error("publish must not run for a delete"); },
    async remove(userId, externalId) { calls.push({ userId, externalId }); return { platform: "juejin", externalId }; },
  };
  const response = await handleJuejinPublicationRequest(new Request(
    "https://integration.test/internal/platform-integration/blog-posts/301/sync/juejin", {
      method: "DELETE", headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: 42, postId: 301, externalId: "7717230298149453878" }),
    },
  ), service);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { platform: "juejin", externalId: "7717230298149453878" });
  assert.deepEqual(calls, [{ userId: 42, externalId: "7717230298149453878" }]);
});

test("Juejin draft delivery stops at the draft and links the editor", async () => {
  const calls = [];
  const credentials = { async require() { return { cookie: "sessionid=abc" }; } };
  const catalog = {
    async ensureFresh() {},
    async resolveCategoryId() { return "6809637767543259144"; },
    async resolveTagId() { return null; },
  };
  const provider = {
    async searchTags() { return []; },
    async createDraft() { return "draft-777"; },
    async publishDraft() { calls.push("publish"); return "article-777"; },
  };
  const service = new JuejinPublicationService(credentials, catalog, provider);
  const result = await service.publish(requestFixture({ delivery: "draft" }));
  assert.deepEqual(result, {
    platform: "juejin",
    externalId: "draft-777",
    url: "https://juejin.cn/editor/drafts/draft-777",
    delivery: "draft",
  });
  // 存草稿绝不能顺手发布出去。
  assert.deepEqual(calls, []);
});

test("Juejin re-sync overwrites the recorded draft instead of leaving a second copy", async () => {
  const calls = [];
  const credentials = { async require() { return { cookie: "sessionid=abc" }; } };
  const catalog = {
    async ensureFresh() {},
    async resolveCategoryId() { return "6809637767543259144"; },
    async resolveTagId() { return null; },
  };
  const provider = {
    async searchTags() { return []; },
    async createDraft(credential, input) { calls.push({ created: input }); return "draft-new"; },
    async updateDraft(credential, draftId, input) { calls.push({ updated: draftId, input }); },
    async publishDraft() { calls.push({ published: true }); return "article-999"; },
  };
  const service = new JuejinPublicationService(credentials, catalog, provider);
  const result = await service.publish(requestFixture({ delivery: "draft", existingDraftId: "draft-777" }));
  assert.deepEqual(result, {
    platform: "juejin",
    externalId: "draft-777",
    url: "https://juejin.cn/editor/drafts/draft-777",
    delivery: "draft",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].updated, "draft-777");
  assert.equal(calls[0].created, undefined);
  // 覆盖用的载荷必须和新建时一致，否则草稿会被清空正文。
  assert.equal(calls[0].input.markdownContent, requestFixture().post.content);
  assert.equal(calls[0].input.categoryId, "6809637767543259144");
});

test("Juejin published delivery ignores a recorded draft id", async () => {
  const calls = [];
  const credentials = { async require() { return { cookie: "sessionid=abc" }; } };
  const catalog = {
    async ensureFresh() {},
    async resolveCategoryId() { return "1"; },
    async resolveTagId() { return null; },
  };
  const provider = {
    async searchTags() { return []; },
    async createDraft() { calls.push("create"); return "draft-500"; },
    async updateDraft() { calls.push("update"); },
    async publishDraft() { return "article-500"; },
  };
  const service = new JuejinPublicationService(credentials, catalog, provider);
  const result = await service.publish(requestFixture({ delivery: "published", existingDraftId: "draft-777" }));
  // 已发布走的是新建草稿再发布；拿旧草稿 id 去覆盖会把别人的草稿改掉。
  assert.deepEqual(calls, ["create"]);
  assert.equal(result.delivery, "published");
  assert.equal(result.externalId, "article-500");
});

test("Juejin API mapper updates a draft in place with the same payload shape as create", async () => {
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: new URL(url), init, body: JSON.parse(init.body) });
    return Response.json({ err_no: 0, err_msg: "success", data: true });
  };
  try {
    const mapper = new JuejinCatalogMapper({});
    await mapper.updateDraft({ cookie: "sessionid=abc", aid: "2608" }, "7717605446487769130", {
      title: "Title", briefContent: "a".repeat(50), markdownContent: "# body",
      categoryId: "6809637767543259144", tagIds: ["6809640407484334093"],
      coverImage: "https://cdn.example.test/cover.png",
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.pathname, "/content_api/v1/article_draft/update");
    assert.equal(calls[0].body.draft_id, "7717605446487769130");
    assert.equal(typeof calls[0].body.draft_id, "string");
    assert.deepEqual(calls[0].body, {
      draft_id: "7717605446487769130",
      title: "Title", brief_content: "a".repeat(50), mark_content: "# body",
      category_id: "6809637767543259144", tag_ids: ["6809640407484334093"],
      link_url: "", cover_image: JSON.stringify({ image_url: "https://cdn.example.test/cover.png" }), edit_type: 10,
      html_content: "deprecated", theme_ids: [], pics: [],
    });
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("Juejin API mapper refuses a draft id that is not numeric before calling out", async () => {
  const previousFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => { called = true; return Response.json({ err_no: 0, data: true }); };
  try {
    const mapper = new JuejinCatalogMapper({});
    await assert.rejects(
      mapper.updateDraft({ cookie: "sessionid=abc", aid: "2608" }, "draft-777", {
        title: "Title", briefContent: "a".repeat(50), markdownContent: "# body",
        categoryId: "1", tagIds: [], coverImage: "",
      }),
      /掘金草稿标识无效/,
    );
    assert.equal(called, false);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("Juejin controller forwards the recorded external id as the draft to overwrite", async () => {
  const calls = [];
  const service = {
    async publish(value) {
      calls.push(value);
      return { platform: "juejin", externalId: value.existingDraftId, url: null, delivery: "draft" };
    },
  };
  const response = await handleJuejinPublicationRequest(new Request(
    "https://integration.test/internal/platform-integration/blog-posts/301/sync/juejin", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...requestFixture(), delivery: "draft", existingExternalId: "7717605446487769130" }),
    },
  ), service);
  assert.equal(response.status, 200);
  assert.equal(calls[0].existingDraftId, "7717605446487769130");
  assert.equal(calls[0].delivery, "draft");

  const blank = await handleJuejinPublicationRequest(new Request(
    "https://integration.test/internal/platform-integration/blog-posts/301/sync/juejin", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...requestFixture(), delivery: "draft", existingExternalId: "   " }),
    },
  ), service);
  assert.equal(blank.status, 200);
  // 空白标识等于没给，不能当成“覆盖草稿 id 为空”。
  assert.equal(calls[1].existingDraftId, undefined);

  const invalid = await handleJuejinPublicationRequest(new Request(
    "https://integration.test/internal/platform-integration/blog-posts/301/sync/juejin", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...requestFixture(), delivery: "draft", existingExternalId: 123 }),
    },
  ), service);
  assert.equal(invalid.status, 400);
  assert.equal(calls.length, 2);
});
