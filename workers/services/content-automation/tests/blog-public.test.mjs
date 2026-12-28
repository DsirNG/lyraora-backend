import assert from "node:assert/strict";
import test from "node:test";
import contentWorker from "../.test-build/index.js";
import { handleBlogPublicRequest } from "../.test-build/controllers/blog-public-controller.js";
import { D1BlogPublicMapper } from "../.test-build/mappers/d1-blog-public-mapper.js";
import { BlogPublicService } from "../.test-build/services/blog-public-service.js";

const token = "blog-public-test-token";

function postRow(overrides = {}) {
  return {
    id: 71,
    title: "Public article",
    summary: "Public summary",
    category: "backend",
    categoryName: "后端技术",
    coverImage: null,
    userId: 42,
    author: "Lyraora",
    date: "2026-10-10",
    readTime: "5 min",
    tips: null,
    views: 0,
    status: 1,
    csdnSynced: 0,
    juejinSynced: 1,
    tagsRaw: "cloudflare,typescript",
    contentInline: "Inline article body",
    contentObjectKey: null,
    ...overrides,
  };
}

function environment() {
  const state = {
    post: postRow(),
    viewDedup: new Map(),
    viewEvents: new Set(),
    batches: 0,
    views: 0,
  };
  const db = {
    prepare(query) {
      let values = [];
      const sql = query.replace(/\s+/g, " ").trim();
      const statement = {
        bind(...bound) { values = bound; return statement; },
        get values() { return values; },
        async first() {
          if (sql.includes("COUNT(*) AS total FROM blog_post")) return { total: 2 };
          if (sql.includes("FROM blog_post p")) return state.post;
          if (sql.includes("COUNT(*) AS count FROM blog_post")) return { count: 3 };
          throw new Error(`Unexpected first query: ${sql}`);
        },
        async all() {
          if (sql.includes("FROM blog_post p")) return { results: [state.post] };
          if (sql.includes("FROM blog_category")) return { results: [{ id: "backend", name: "后端技术", count: 1 }] };
          if (sql.includes("FROM blog_tag")) return { results: [{ name: "cloudflare", count: 1 }] };
          throw new Error(`Unexpected all query: ${sql}`);
        },
        async run() { return { success: true, meta: { changes: 0 } }; },
      };
      return statement;
    },
    async batch(statements) {
      if (statements.length === 2) return [
        { success: true, meta: { changes: 0 }, results: [await statements[0].first()] },
        { success: true, meta: { changes: 0 }, results: (await statements[1].all()).results },
      ];
      state.batches += 1;
      const [deleteDedup, createDedup, createView, increment] = statements;
      const [dedupeKey, now] = deleteDedup.values;
      const current = state.viewDedup.get(dedupeKey);
      if (current && current.expiresAt <= now) state.viewDedup.delete(dedupeKey);

      const [newKey, eventId, expiresAt] = createDedup.values;
      if (!state.viewDedup.has(newKey)) state.viewDedup.set(newKey, { eventId, expiresAt });

      const [viewEventId, postId] = createView.values;
      if (state.viewDedup.get(newKey)?.eventId === viewEventId) state.viewEvents.add(viewEventId);

      const [updatedAt, updatedPostId, incrementEventId] = increment.values;
      void updatedAt;
      if (updatedPostId === state.post.id && state.viewEvents.has(incrementEventId)) {
        state.views += 1;
        state.post.views = state.views;
        return [{ success: true, meta: { changes: 0 } }, { success: true, meta: { changes: 0 } },
          { success: true, meta: { changes: 1 } }, { success: true, meta: { changes: 1 } }];
      }
      return [{ success: true, meta: { changes: 0 } }, { success: true, meta: { changes: 0 } },
        { success: true, meta: { changes: 0 } }, { success: true, meta: { changes: 0 } }];
    },
  };
  return { state, INTERNAL_SERVICE_TOKEN: token, DB: db };
}

function request(path, options = {}) {
  return new Request(`https://content.test${path}`, {
    ...options,
    headers: {
      "x-dinqor-service-token": token,
      ...(options.headers ?? {}),
    },
  });
}

test("public blog list, detail, and taxonomy keep the response envelope and fields", async () => {
  const env = environment();
  const listed = await contentWorker.fetch(request("/api/blog/posts?page=0&size=100&category=backend"), env);
  assert.equal(listed.status, 200);
  const listBody = await listed.json();
  assert.equal(listBody.code, 200);
  assert.equal(listBody.data.current, 1);
  assert.equal(listBody.data.size, 50);
  assert.equal(listBody.data.records[0].content, null);
  assert.deepEqual(listBody.data.records[0].tags, ["cloudflare", "typescript"]);
  assert.equal(listBody.data.records[0].juejinSynced, true);

  const detail = await contentWorker.fetch(request("/api/blog/posts/71"), env);
  assert.equal(detail.status, 200);
  assert.equal((await detail.json()).data.content, "Inline article body");

  const categories = await contentWorker.fetch(request("/api/blog/categories"), env);
  assert.equal((await categories.json()).data[0].id, "backend");
  const popularTags = await contentWorker.fetch(request("/api/blog/tags/popular?limit=100"), env);
  assert.equal((await popularTags.json()).data[0].name, "cloudflare");
});

test("public article views count once per edge IP during the 24-hour dedupe window", async () => {
  const env = environment();
  const viewRequest = () => request("/api/blog/posts/71/view", {
    method: "POST",
    headers: { "x-dinqor-client-ip": "203.0.113.42", "user-agent": "smoke-agent" },
  });
  const first = await contentWorker.fetch(viewRequest(), env);
  assert.deepEqual((await first.json()).data, { counted: true });
  const second = await contentWorker.fetch(viewRequest(), env);
  assert.deepEqual((await second.json()).data, { counted: false });
  assert.equal(env.state.views, 1);
  assert.equal(env.state.batches, 2);
});

test("managed blog count validates its owner projection and returns the legacy shape", async () => {
  const env = environment();
  const result = await contentWorker.fetch(request("/internal/content/profile/managed-count", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId: 42 }),
  }), env);
  assert.deepEqual(await result.json(), { count: 3 });
});

test("CONTENT_MINIAPP_ARTICLES_ENABLED=false returns the fallback notice article only for WeChat mini-program requests", async () => {
  const env = environment();
  const service = new BlogPublicService(new D1BlogPublicMapper(env.DB));
  const miniappHeaders = {
    referer: "https://servicewechat.com/wx63b2e6732ff75cc8/devtools/page-frame.html",
  };

  const mpPosts = await handleBlogPublicRequest(
    request("/api/blog/posts?page=1&size=10", { headers: miniappHeaders }),
    service,
    { miniappArticlesEnabled: false },
  );
  assert.equal(mpPosts.status, 200);
  const mpListData = (await mpPosts.json()).data;
  assert.equal(mpListData.total, 1);
  assert.equal(mpListData.pages, 1);
  assert.equal(mpListData.hasMore, false);
  assert.equal(mpListData.records.length, 1);
  assert.equal(mpListData.records[0].id, 999999001);
  assert.equal(mpListData.records[0].title, "DinQor 内容专栏更新说明");

  const mpDetail = await handleBlogPublicRequest(
    request("/api/blog/posts/999999001", { headers: miniappHeaders }),
    service,
    { miniappArticlesEnabled: false },
  );
  assert.equal(mpDetail.status, 200);
  assert.match((await mpDetail.json()).data.content, /内容专栏升级中/);

  const mpView = await handleBlogPublicRequest(
    request("/api/blog/posts/999999001/view", { method: "POST", headers: miniappHeaders }),
    service,
    { miniappArticlesEnabled: false },
  );
  assert.equal(mpView.status, 200);
  assert.deepEqual((await mpView.json()).data, { counted: false });

  const mpRecent = await handleBlogPublicRequest(
    request("/api/blog/posts/recent?limit=5", { headers: miniappHeaders }),
    service,
    { miniappArticlesEnabled: false },
  );
  assert.equal((await mpRecent.json()).data.length, 1);

  const mpCategories = await handleBlogPublicRequest(
    request("/api/blog/categories", { headers: miniappHeaders }),
    service,
    { miniappArticlesEnabled: false },
  );
  assert.deepEqual((await mpCategories.json()).data, [{ id: "notice", name: "公告", count: 1 }]);

  const mpTags = await handleBlogPublicRequest(
    request("/api/blog/tags/popular?limit=10", { headers: miniappHeaders }),
    service,
    { miniappArticlesEnabled: false },
  );
  assert.equal((await mpTags.json()).data.length, 2);

  // Normal web traffic is unaffected
  const webPosts = await handleBlogPublicRequest(
    request("/api/blog/posts?page=1&size=10"),
    service,
    { miniappArticlesEnabled: false },
  );
  assert.equal(webPosts.status, 200);
  assert.equal((await webPosts.json()).data.records.length, 1);
  assert.equal((await handleBlogPublicRequest(request("/api/blog/posts?page=1&size=10"), service, { miniappArticlesEnabled: false })).status, 200);

  const webCategories = await handleBlogPublicRequest(
    request("/api/blog/categories"),
    service,
    { miniappArticlesEnabled: false },
  );
  assert.equal((await webCategories.json()).data[0].id, "backend");
});

test("official posts have stable public views without changing analytics or matching names", async () => {
  const row = postRow({ userId: 1, views: 12 });
  const service = new BlogPublicService({ recentPublished: async () => [row, postRow()] });
  const [official, other] = await service.recentPublished(2);
  assert.ok(official.views >= 72 && official.views <= 312);
  assert.equal(other.views, 0);
  assert.equal(row.views, 12);
  row.views++;
  assert.equal((await service.recentPublished(2))[0].views, official.views + 1);
});
