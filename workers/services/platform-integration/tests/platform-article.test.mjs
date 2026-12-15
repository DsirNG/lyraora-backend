import assert from "node:assert/strict";
import test from "node:test";
import { handlePlatformArticleRequest } from "../.test-build/controllers/platform-article-controller.js";
import { CsdnPublicationMapper } from "../.test-build/mappers/csdn-publication-mapper.js";
import { JuejinCatalogMapper } from "../.test-build/mappers/juejin-catalog-mapper.js";
import { PlatformCredentialError } from "../.test-build/services/platform-credential-service.js";

const csdnEnv = { PLATFORM_CSDN_API_KEY: "api-key", PLATFORM_CSDN_WEB_CONSOLE_SECRET: "web-secret" };

function withFetch(handler, run) {
  const previous = globalThis.fetch;
  globalThis.fetch = handler;
  return run().finally(() => { globalThis.fetch = previous; });
}

test("CSDN listing signs the target including its query string", async () => {
  const calls = [];
  await withFetch(async (url, init) => {
    const target = new URL(url);
    calls.push({ url: target, init });
    if (target.pathname === "/blog-console-api/v1/user/info") {
      return Response.json({ code: 200, data: { username: "alice" } });
    }
    return Response.json({
      code: 200,
      data: { articleList: [{ articleId: 9001, title: "Hello", status: 1, postTime: 1796000000000 }], total: 41 },
    });
  }, async () => {
    const mapper = new CsdnPublicationMapper(csdnEnv);
    const page = await mapper.listArticles({ cookie: "CSDN=private-cookie" }, 2, 20);
    assert.equal(page.records.length, 1);
    assert.deepEqual(page.records[0], {
      externalId: "9001",
      title: "Hello",
      url: "https://blog.csdn.net/alice/article/details/9001",
      kind: "published",
      status: "已发布",
      // 控制台时间戳按北京时间标注，比真实时刻早 8 小时。
      publishedAt: new Date(1796000000000 - 8 * 3600 * 1000).toISOString(),
    });
    // 41 条、每页 20 ⇒ 第 2 页还有下一页
    assert.equal(page.hasMore, true);
    assert.equal(page.cursor, "3");
  });
  // 列表 + 账号名（列表不带公开链接，需用账号名补全）
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url.pathname, "/blog/phoenix/console/v1/article/list");
  assert.equal(calls[0].url.search, "?page=2&pageSize=20");
  assert.equal(calls[0].init.method, "GET");
  assert.ok(calls[0].init.headers["x-ca-signature"]);
  assert.equal(calls[0].init.headers["x-ca-signature-headers"], "x-ca-key,x-ca-nonce");
});

test("CSDN listing maps console states onto draft and published kinds", async () => {
  await withFetch(async (url) => {
    if (new URL(url).pathname === "/blog-console-api/v1/user/info") {
      return Response.json({ code: 200, data: { username: "alice" } });
    }
    return Response.json({
      code: 200,
      data: [
        { articleId: 1, title: "draft", status: 2 },
        { articleId: 2, title: "pending", status: 16 },
        { articleId: 3, title: "rejected", status: 99 },
        { articleId: 4, title: "private", status: 64 },
        { articleId: 5, title: "odd", status: 12345 },
      ],
    });
  }, async () => {
    const mapper = new CsdnPublicationMapper(csdnEnv);
    const page = await mapper.listArticles({ cookie: "CSDN=private-cookie" }, 1, 20);
    assert.deepEqual(page.records.map((item) => [item.kind, item.status]), [
      ["draft", "草稿"],
      ["draft", "待审核"],
      ["draft", "审核未通过"],
      ["published", "仅我可见"],
      ["published", "状态 12345"],
    ]);
    // 草稿指向控制台编辑器，已发布指向公开文章页
    assert.equal(page.records[0].url, "https://mp.csdn.net/mp_blog/creation/editor/1");
    assert.equal(page.records[3].url, "https://blog.csdn.net/alice/article/details/4");
    // 没有 total 也没有填满一页 ⇒ 视为最后一页
    assert.equal(page.hasMore, false);
  });
});

test("CSDN listing keeps a provider URL when the console returns one", async () => {
  await withFetch(async () => Response.json({
    code: 200,
    data: { list: [{ articleId: 7, title: "linked", status: 1, url: "https://blog.csdn.net/alice/article/details/7" }], total: 1 },
  }), async () => {
    const mapper = new CsdnPublicationMapper(csdnEnv);
    const page = await mapper.listArticles({ cookie: "CSDN=private-cookie" }, 1, 20);
    assert.equal(page.records[0].url, "https://blog.csdn.net/alice/article/details/7");
    assert.equal(page.hasMore, false);
    assert.equal(page.cursor, null);
  });
});

test("CSDN listing reports an expired session as such", async () => {
  await withFetch(async () => new Response('{"code":401,"message":"未授权"}', { status: 401 }), async () => {
    const mapper = new CsdnPublicationMapper(csdnEnv);
    await assert.rejects(
      () => mapper.listArticles({ cookie: "CSDN=private-cookie" }, 1, 20),
      (error) => error.sessionExpired === true,
    );
  });
});

test("Juejin published listing reads the nested article_info shape", async () => {
  const calls = [];
  await withFetch(async (url, init) => {
    calls.push({ url: new URL(url), body: JSON.parse(init.body) });
    return Response.json({
      err_no: 0,
      cursor: "20",
      data: [{
        article_id: "7717230298149453878",
        article_info: { article_id: "7717230298149453878", title: "Juejin post", ctime: "1796000000" },
      }],
    });
  }, async () => {
    const mapper = new JuejinCatalogMapper({});
    const page = await mapper.listArticles({ cookie: "session=1" }, "published", "0");
    assert.deepEqual(page.records[0], {
      externalId: "7717230298149453878",
      title: "Juejin post",
      url: "https://juejin.cn/post/7717230298149453878",
      kind: "published",
      status: "已发布",
      publishedAt: new Date(1796000000000).toISOString(),
    });
    assert.equal(page.cursor, "20");
    assert.equal(page.hasMore, true);
  });
  assert.equal(calls[0].url.pathname, "/content_api/v1/article/query_list");
  assert.deepEqual(calls[0].body, { cursor: "0", sort_type: 2 });
});

test("Juejin draft listing identifies drafts by draft_id and links the editor", async () => {
  const calls = [];
  await withFetch(async (url, init) => {
    calls.push({ url: new URL(url), body: JSON.parse(init.body) });
    // 游标没有前进时不再给出下一页，避免翻页死循环。
    return Response.json({
      err_no: 0,
      cursor: "0",
      data: [
        // 未发布草稿的 article_id 恒为 "0"，身份在 id 上。
        { id: "987", article_id: "0", title: "Draft", ctime: "1796000000" },
        { id: "123", title: "Flat", ctime: "1796000000" },
      ],
    });
  }, async () => {
    const mapper = new JuejinCatalogMapper({});
    const page = await mapper.listArticles({ cookie: "session=1" }, "draft", "0", 5);
    assert.deepEqual(page.records.map((item) => item.externalId), ["987", "123"]);
    assert.equal(page.records[0].url, "https://juejin.cn/editor/drafts/987");
    assert.equal(page.records[0].kind, "draft");
    assert.equal(page.records[0].status, "草稿");
    assert.equal(page.hasMore, false);
    assert.equal(page.cursor, null);
  });
  assert.equal(calls[0].url.pathname, "/content_api/v1/article_draft/query_list");
  // 单页条数必须真的发出去，否则前端分页是按平台默认值走的。
  assert.deepEqual(calls[0].body, { cursor: "0", limit: 5 });
});

test("Juejin draft listing falls back to 20 per page when the caller does not ask", async () => {
  const calls = [];
  await withFetch(async (url, init) => {
    calls.push({ url: new URL(url), body: JSON.parse(init.body) });
    return Response.json({ err_no: 0, cursor: "", data: [] });
  }, async () => {
    const mapper = new JuejinCatalogMapper({});
    await mapper.listArticles({ cookie: "session=1" }, "draft", "0");
  });
  assert.deepEqual(calls[0].body, { cursor: "0", limit: 20 });
});

function stubServices() {
  const calls = [];
  return {
    calls,
    services: {
      csdn: {
        async listArticles(userId, page, size) {
          calls.push({ platform: "csdn", userId, page, size });
          return { records: [], cursor: null, hasMore: false };
        },
        async remove(userId, externalId) {
          calls.push({ platform: "csdn", action: "remove", userId, externalId });
          return { platform: "csdn", externalId };
        },
      },
      juejin: {
        async listArticles(userId, kind, cursor) {
          calls.push({ platform: "juejin", userId, kind, cursor });
          return { records: [], cursor: null, hasMore: false };
        },
        async remove(userId, externalId, kind) {
          calls.push({ platform: "juejin", action: "remove", userId, externalId, kind });
          return { platform: "juejin", externalId };
        },
      },
      wechat: {
        async listDrafts(userId, cursor, size) {
          calls.push({ platform: "wechat_mp", kind: "draft", userId, cursor, size });
          return { records: [], cursor: null, hasMore: false };
        },
        async listPublished(userId, cursor, size) {
          calls.push({ platform: "wechat_mp", kind: "published", userId, cursor, size });
          return { records: [], cursor: null, hasMore: false };
        },
      },
    },
  };
}

test("platform article route ignores unrelated paths", async () => {
  const { services } = stubServices();
  const response = await handlePlatformArticleRequest(
    new Request("http://local/internal/platform-integration/articles/zhihu?userId=1"),
    services,
  );
  assert.equal(response, null);
});

test("platform article route rejects a missing user", async () => {
  const { services } = stubServices();
  const response = await handlePlatformArticleRequest(
    new Request("http://local/internal/platform-integration/articles/csdn"),
    services,
  );
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.message, "站外文章列表参数非法");
});

test("platform article route forwards CSDN paging and Juejin kind", async () => {
  const { services, calls } = stubServices();
  const csdn = await handlePlatformArticleRequest(
    new Request("http://local/internal/platform-integration/articles/csdn?userId=7&cursor=3&size=15"),
    services,
  );
  assert.equal(csdn.status, 200);
  assert.deepEqual(calls[0], { platform: "csdn", userId: 7, page: 3, size: 15 });

  const juejin = await handlePlatformArticleRequest(
    new Request("http://local/internal/platform-integration/articles/juejin?userId=7&kind=draft&cursor=abc"),
    services,
  );
  assert.equal(juejin.status, 200);
  assert.deepEqual(calls[1], { platform: "juejin", userId: 7, kind: "draft", cursor: "abc" });

  // 公众号不指定 kind 时读草稿箱；单页上限按微信的 20 截断。
  const wechat = await handlePlatformArticleRequest(
    new Request("http://local/internal/platform-integration/articles/wechat_mp?userId=7&cursor=20&size=50"),
    services,
  );
  assert.equal(wechat.status, 200);
  assert.equal((await wechat.json()).kind, "draft");
  assert.deepEqual(calls[2], { platform: "wechat_mp", kind: "draft", userId: 7, cursor: "20", size: 20 });

  // 明确要已发布时走群发列表，拿到的是真实公开链接。
  const published = await handlePlatformArticleRequest(
    new Request("http://local/internal/platform-integration/articles/wechat_mp?userId=7&kind=published"),
    services,
  );
  assert.equal(published.status, 200);
  assert.equal((await published.json()).kind, "published");
  assert.deepEqual(calls[3], { platform: "wechat_mp", kind: "published", userId: 7, cursor: "", size: 20 });
});

test("platform article route turns a credential error into its own status", async () => {
  const services = {
    csdn: {
      async listArticles() {
        throw new PlatformCredentialError(409, "CSDN 授权已失效，请重新授权");
      },
    },
    juejin: { async listArticles() { throw new Error("unused"); } },
    wechat: {
      async listDrafts() { throw new Error("unused"); },
      async listPublished() { throw new Error("unused"); },
    },
  };
  const response = await handlePlatformArticleRequest(
    new Request("http://local/internal/platform-integration/articles/csdn?userId=7"),
    services,
  );
  assert.equal(response.status, 409);
});

test("platform article route deletes through the right platform and refuses WeChat", async () => {
  const { services, calls } = stubServices();
  const csdn = await handlePlatformArticleRequest(new Request(
    "http://local/internal/platform-integration/articles/csdn?userId=7&externalId=172237936",
    { method: "DELETE" },
  ), services);
  assert.equal(csdn.status, 200);
  assert.deepEqual(await csdn.json(), { platform: "csdn", externalId: "172237936" });

  const juejin = await handlePlatformArticleRequest(new Request(
    "http://local/internal/platform-integration/articles/juejin?userId=7&externalId=7717605446487769130&kind=draft",
    { method: "DELETE" },
  ), services);
  assert.equal(juejin.status, 200);
  // 草稿必须带 kind，否则会打到已发布删除接口，平台回成功但草稿还在。
  assert.deepEqual(calls.filter((call) => call.action === "remove"), [
    { platform: "csdn", action: "remove", userId: 7, externalId: "172237936" },
    { platform: "juejin", action: "remove", userId: 7, externalId: "7717605446487769130", kind: "draft" },
  ]);

  const wechat = await handlePlatformArticleRequest(new Request(
    "http://local/internal/platform-integration/articles/wechat_mp?userId=7&externalId=media-1",
    { method: "DELETE" },
  ), services);
  assert.equal(wechat.status, 400);
  assert.match((await wechat.json()).message, /公众号不支持/);

  const missing = await handlePlatformArticleRequest(new Request(
    "http://local/internal/platform-integration/articles/csdn?userId=7",
    { method: "DELETE" },
  ), services);
  assert.equal(missing.status, 400);
  assert.match((await missing.json()).message, /删除参数非法/);
  assert.equal(calls.filter((call) => call.action === "remove").length, 2);
});
