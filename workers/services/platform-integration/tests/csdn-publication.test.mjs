import assert from "node:assert/strict";
import test from "node:test";
import rawWorker from "../.test-build/index.js";
import { workerWithAdminSettings } from "../../../scripts/admin-settings-fixture.mjs";
const integrationWorker = workerWithAdminSettings(rawWorker, "platform-integration");
import { handleCsdnPublicationRequest } from "../.test-build/controllers/csdn-publication-controller.js";
import { CsdnProviderError } from "../.test-build/interfaces/csdn-publication-port.js";
import { CsdnPublicationMapper } from "../.test-build/mappers/csdn-publication-mapper.js";
import { CsdnPublicationService } from "../.test-build/services/csdn-publication-service.js";
import { PlatformCredentialError } from "../.test-build/services/platform-credential-service.js";

const token = "csdn-publication-test-token";
const encryptionKey = Buffer.alloc(32, 9).toString("base64");

function input(overrides = {}) {
  return {
    userId: 42,
    postId: 301,
    title: "Worker architecture",
    summary: "A practical summary",
    content: "# Introduction\n\n![diagram](https://images.example.test/diagram.png)",
    category: "后端技术",
    coverImage: null,
    tags: ["cloudflare", "typescript"],
    ...overrides,
  };
}

function d1Fixture() {
  let credential = null;
  return {
    get credential() { return credential; },
    prepare(sql) {
      let values = [];
      const query = {
        bind(...args) { values = args; return query; },
        async first() {
          if (sql.includes("FROM platform_credential")) return credential ? { ...credential } : null;
          throw new Error(`unexpected SQL: ${sql}`);
        },
        async run() {
          if (sql.includes("INSERT INTO platform_credential")) {
            credential = {
              userId: values[0], platform: values[1], encryptedCredential: values[2],
              accountName: values[3], status: "ACTIVE",
            };
            return { success: true, meta: { changes: 1 } };
          }
          if (sql.includes("UPDATE platform_credential")) {
            if (credential?.status === "ACTIVE") credential.status = "EXPIRED";
            return { success: true, meta: { changes: credential ? 1 : 0 } };
          }
          throw new Error(`unexpected SQL: ${sql}`);
        },
      };
      return query;
    },
  };
}

test("CSDN save always carries a tag because untagged articles are rejected", async () => {
  const previousFetch = globalThis.fetch;
  let saveBody;
  globalThis.fetch = async (url, init) => {
    if (new URL(url).pathname === "/blog-console-api/v1/postedit/saveArticle") {
      saveBody = JSON.parse(init.body);
      return new Response('{"code":200,"data":{"article_id":7,"url":"https://blog.csdn.net/alice/article/details/7"}}');
    }
    throw new Error(`unexpected request: ${url}`);
  };
  try {
    const mapper = new CsdnPublicationMapper({
      PLATFORM_CSDN_API_KEY: "api-key",
      PLATFORM_CSDN_WEB_CONSOLE_SECRET: "web-secret",
    });
    await mapper.publish({ cookie: "CSDN=private-cookie" }, input({ content: "# no images", tags: [] }));
    assert.equal(saveBody.tags, "后端技术");
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("CSDN mapper uploads Markdown images and signs the legacy save request", async () => {
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: new URL(url), init, body: JSON.parse(init.body) });
    return calls.length === 1
      ? Response.json({ code: 200, data: "https://img.csdn.net/hosted/diagram.png" })
      : new Response('{"code":200,"data":{"article_id":1234567890123456789,"url":"https://blog.csdn.net/alice/article/details/301"}}');
  };
  try {
    const mapper = new CsdnPublicationMapper({
      PLATFORM_CSDN_API_KEY: "api-key",
      PLATFORM_CSDN_WEB_CONSOLE_SECRET: "web-secret",
    });
    const result = await mapper.publish({ cookie: "CSDN=private-cookie" }, input());
    assert.deepEqual(result, {
      externalId: "1234567890123456789",
      url: "https://blog.csdn.net/alice/article/details/301",
      delivery: "published",
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url.origin, "https://bizapi.csdn.net");
    assert.equal(calls[0].url.pathname, "/resource-api/v1/image/external/storage");
    assert.equal(calls[0].body.art_id, "-301");
    assert.equal(calls[0].init.headers["x-ca-signature-headers"], "x-ca-key,x-ca-nonce,x-ca-timestamp");
    assert.ok(calls[0].init.headers["x-ca-signature"]);
    assert.equal(calls[1].url.pathname, "/blog-console-api/v1/postedit/saveArticle");
    assert.equal(calls[1].init.headers.cookie, "CSDN=private-cookie");
    assert.equal(calls[1].init.headers["x-ca-signature-headers"], "x-ca-key,x-ca-nonce");
    assert.equal(calls[1].body.categories, "后端技术");
    assert.equal(calls[1].body.tags, "cloudflare,typescript");
    assert.match(calls[1].body.content, /src="https:\/\/img\.csdn\.net\/hosted\/diagram\.png"/);
    assert.match(calls[1].body.content, /^<h1>Introduction<\/h1>/);
    assert.doesNotMatch(calls[1].body.content, /https:\/\/lyraora\.com\/blog\/301/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("CSDN Markdown conversion escapes raw HTML and drops active or local URLs", async () => {
  const previousFetch = globalThis.fetch;
  let saveBody;
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++;
    saveBody = JSON.parse(init.body);
    return Response.json({ code: 200, data: { article_id: "302", url: "https://blog.csdn.net/alice/article/details/302" } });
  };
  try {
    const mapper = new CsdnPublicationMapper({ PLATFORM_CSDN_API_KEY: "key", PLATFORM_CSDN_WEB_CONSOLE_SECRET: "secret" });
    await mapper.publish({ cookie: "CSDN=session" }, input({
      postId: 302,
      content: '<section data-wechat-only="1"><p style="color:#888;">仅公众号显示的引导块</p></section>\n\n<section style="color:#303238;"><p style="font-size:19px;" onclick="evil()">导语第一句。<br/>导语第二句。</p></section>\n\n<script>alert("x")</script>\n\n[bad](javascript:alert(1))\n\n![local](http://127.0.0.1/private.png)',
    }));
    assert.equal(calls, 1);
    assert.doesNotMatch(saveBody.content, /原文链接|仅公众号显示的引导块|data-wechat-only/);
    assert.match(saveBody.content, /<p>导语第一句。<br \/>导语第二句。<\/p>/);
    assert.doesNotMatch(saveBody.content, /&lt;section|style=|onclick=/);
    assert.match(saveBody.content, /&lt;script&gt;/);
    assert.doesNotMatch(saveBody.content, /<script|href="javascript:|src="http:\/\/127\.0\.0\.1/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("CSDN quota rejections surface as 429 instead of an outage", async () => {
  const credentials = {
    async require() { return { cookie: "CSDN=session" }; },
    async markExpired() { throw new Error("a quota rejection must not expire the credential"); },
  };
  const service = new CsdnPublicationService(credentials, {
    async publish() { throw new CsdnProviderError(false, "CSDN 今日保存数量已达上限（每天 3 篇），请明天再试", true); },
  });
  await assert.rejects(service.publish(input()), (error) => {
    assert.ok(error instanceof PlatformCredentialError);
    assert.equal(error.status, 429);
    assert.match(error.message, /每天 3 篇/);
    return true;
  });
});

test("CSDN controller forwards the quota code so the ledger can name the reason", async () => {
  const service = {
    async publish() {
      throw new PlatformCredentialError(429, "CSDN 今日保存数量已达上限（每天 3 篇），请明天再试", false, "CSDN_DAILY_LIMIT");
    },
  };
  const response = await handleCsdnPublicationRequest(new Request(
    "https://integration.test/internal/platform-integration/blog-posts/301/sync/csdn", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: 42, postId: 301, post: { ...input(), id: 301 } }),
    },
  ), service);
  assert.equal(response.status, 429);
  const body = await response.json();
  assert.equal(body.data.code, "CSDN_DAILY_LIMIT");
  assert.equal(body.data.outcomeUnknown, false);
});

test("CSDN controller hands the requested delivery to the service instead of dropping it", async () => {
  const calls = [];
  const service = {
    async publish(value) {
      calls.push(value);
      return { platform: "csdn", externalId: "1", url: "https://editor.csdn.net/md/?articleId=1", delivery: value.delivery };
    },
  };
  const path = "https://integration.test/internal/platform-integration/blog-posts/301/sync/csdn";
  const draft = await handleCsdnPublicationRequest(new Request(path, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId: 42, postId: 301, delivery: "draft", post: { ...input(), id: 301 } }),
  }), service);
  assert.equal(draft.status, 200);
  assert.equal(calls[0].delivery, "draft");

  const invalid = await handleCsdnPublicationRequest(new Request(path, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId: 42, postId: 301, delivery: "later", post: { ...input(), id: 301 } }),
  }), service);
  assert.equal(invalid.status, 400);
  assert.equal(calls.length, 1);
});

test("CSDN mapper deletes through the console endpoint with the shallow flag", async () => {
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: new URL(url), init, body: JSON.parse(init.body) });
    return Response.json({ code: 200, message: "success", data: true });
  };
  try {
    const mapper = new CsdnPublicationMapper({
      PLATFORM_CSDN_API_KEY: "api-key",
      PLATFORM_CSDN_WEB_CONSOLE_SECRET: "web-secret",
    });
    await mapper.remove({ cookie: "CSDN=private-cookie" }, "172179977");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.origin, "https://bizapi.csdn.net");
    assert.equal(calls[0].url.pathname, "/blog/phoenix/console/v1/article/del");
    // Deep delete is rejected for normal articles, so the shallow form is the supported one.
    assert.deepEqual(calls[0].body, { articleId: "172179977", deep: false });
    assert.equal(calls[0].init.headers.cookie, "CSDN=private-cookie");
    assert.equal(calls[0].init.headers["x-ca-signature-headers"], "x-ca-key,x-ca-nonce");
    assert.ok(calls[0].init.headers["x-ca-signature"]);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("CSDN delete treats an already-removed article as done", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ code: 400, message: "文章不存在!" }, { status: 400 });
  try {
    const mapper = new CsdnPublicationMapper({
      PLATFORM_CSDN_API_KEY: "api-key",
      PLATFORM_CSDN_WEB_CONSOLE_SECRET: "web-secret",
    });
    await assert.doesNotReject(mapper.remove({ cookie: "CSDN=private-cookie" }, "172179977"));
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("CSDN delete refuses a save receipt that carries no article id", async () => {
  const mapper = new CsdnPublicationMapper({
    PLATFORM_CSDN_API_KEY: "api-key",
    PLATFORM_CSDN_WEB_CONSOLE_SECRET: "web-secret",
  });
  await assert.rejects(mapper.remove({ cookie: "CSDN=private-cookie" }, "accepted:301"),
    /无法在平台内删除/);
});

test("CSDN controller routes a delete request to the removal path", async () => {
  const calls = [];
  const service = {
    async publish() { throw new Error("publish must not run for a delete"); },
    async remove(userId, externalId) { calls.push({ userId, externalId }); return { platform: "csdn", externalId }; },
  };
  const response = await handleCsdnPublicationRequest(new Request(
    "https://integration.test/internal/platform-integration/blog-posts/301/sync/csdn", {
      method: "DELETE", headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: 42, postId: 301, externalId: "172179977" }),
    },
  ), service);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { platform: "csdn", externalId: "172179977" });
  assert.deepEqual(calls, [{ userId: 42, externalId: "172179977" }]);
});

test("CSDN expired-session errors invalidate the user's stored credential", async () => {
  let expired = false;
  const credentials = {
    async require(userId, platform) { assert.equal(userId, 42); assert.equal(platform, "csdn"); return { cookie: "CSDN=session" }; },
    async markExpired(userId, platform) { expired = userId === 42 && platform === "csdn"; },
  };
  const service = new CsdnPublicationService(credentials, {
    async publish() { throw new CsdnProviderError(true, "session expired"); },
  });
  await assert.rejects(service.publish(input()),
    (error) => error instanceof PlatformCredentialError && error.status === 409);
  assert.equal(expired, true);
});

test("CSDN publication controller validates its owner projection", async () => {
  const calls = [];
  const service = { async publish(value) { calls.push(value); return { platform: "csdn", externalId: "301", url: "https://blog.csdn.net/a/301" }; } };
  const path = "https://integration.test/internal/platform-integration/blog-posts/301/sync/csdn";
  const response = await handleCsdnPublicationRequest(new Request(path, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId: 42, postId: 301, post: { ...input(), id: 301, categoryName: "后端技术" } }),
  }), service);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { platform: "csdn", externalId: "301", url: "https://blog.csdn.net/a/301" });
  assert.equal(calls[0].category, "后端技术");
  assert.equal(calls[0].userId, 42);

  const mismatch = await handleCsdnPublicationRequest(new Request(path, {
    method: "POST", body: JSON.stringify({ userId: 42, postId: 302, post: { title: "x", content: "y" } }),
  }), service);
  assert.equal(mismatch.status, 400);
  const oversized = await handleCsdnPublicationRequest(new Request(path, {
    method: "POST", headers: { "content-length": "5000000" }, body: "{}",
  }), service);
  assert.equal(oversized.status, 413);
});

test("CSDN publication endpoint requires the internal service token and uses the user's encrypted cookie", async () => {
  const db = d1Fixture();
  const env = {
    DB: db,
    INTERNAL_SERVICE_TOKEN: token,
    PLATFORM_CREDENTIAL_ENCRYPTION_KEY: encryptionKey,
    PLATFORM_CSDN_API_KEY: "api-key",
    PLATFORM_CSDN_WEB_CONSOLE_SECRET: "web-secret",
  };
  const importRequest = new Request("https://integration.test/internal/v1/platform-credentials/42/csdn", {
    method: "PUT",
    headers: { "content-type": "application/json", "x-dinqor-service-token": token },
    body: JSON.stringify({ credential: { cookie: "UserToken=private-cookie", username: "alice" }, accountName: "alice" }),
  });
  assert.equal((await integrationWorker.fetch(importRequest, env)).status, 200);
  const denied = await integrationWorker.fetch(new Request(
    "https://integration.test/internal/platform-integration/blog-posts/301/sync/csdn", {
      method: "POST", headers: { "content-type": "application/json", "x-dinqor-service-token": "wrong" },
      body: JSON.stringify({ userId: 42, postId: 301, post: { title: "Title", content: "Body" } }),
    },
  ), env);
  assert.equal(denied.status, 401);

  const previousFetch = globalThis.fetch;
  let requestHeaders;
  globalThis.fetch = async (_url, init) => {
    requestHeaders = new Headers(init.headers);
    return Response.json({ code: 200, data: { article_id: "301", url: "https://blog.csdn.net/alice/301" } });
  };
  try {
    const published = await integrationWorker.fetch(new Request(
      "https://integration.test/internal/platform-integration/blog-posts/301/sync/csdn", {
        method: "POST", headers: { "content-type": "application/json", "x-dinqor-service-token": token },
        body: JSON.stringify({ userId: 42, postId: 301, post: { id: 301, title: "Title", content: "Body" } }),
      },
    ), env);
    assert.equal(published.status, 200);
    const result = await published.json();
    assert.deepEqual(result, {
      platform: "csdn", externalId: "301", url: "https://blog.csdn.net/alice/301",
      delivery: "published",
    });
    assert.equal(requestHeaders.get("cookie"), "UserToken=private-cookie");
    assert.doesNotMatch(JSON.stringify(result), /private-cookie/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("a disabled platform blocks the CSDN-specific sync path before the provider is called", async () => {
  const env = {
    DB: d1Fixture(),
    INTERNAL_SERVICE_TOKEN: token,
    PLATFORM_CREDENTIAL_ENCRYPTION_KEY: encryptionKey,
    PLATFORM_CSDN_API_KEY: "api-key",
    PLATFORM_CSDN_WEB_CONSOLE_SECRET: "web-secret",
  };
  await integrationWorker.fetch(new Request("https://integration.test/internal/v1/platform-credentials/42/csdn", {
    method: "PUT", headers: { "content-type": "application/json", "x-dinqor-service-token": token },
    body: JSON.stringify({ credential: { cookie: "UserToken=private-cookie", username: "alice" }, accountName: "alice" }),
  }), env);

  const previousFetch = globalThis.fetch;
  let providerCalls = 0;
  globalThis.fetch = async () => {
    providerCalls += 1;
    return Response.json({ code: 200, data: {} });
  };
  try {
    const disabled = { ...env, PLATFORM_CSDN_PUBLISHING_ENABLED: "false" };
    const blocked = await integrationWorker.fetch(new Request(
      "https://integration.test/internal/platform-integration/blog-posts/301/sync/csdn", {
        method: "POST", headers: { "content-type": "application/json", "x-dinqor-service-token": token },
        body: JSON.stringify({ userId: 42, postId: 301, post: { id: 301, title: "Title", content: "Body" } }),
      },
    ), disabled);
    assert.equal(blocked.status, 409);
    assert.match((await blocked.json()).message, /发布已停用/);
    assert.equal(providerCalls, 0);

    // Removing a published article is cleanup; switching publishing off must not trap it on the platform.
    const removal = await integrationWorker.fetch(new Request(
      "https://integration.test/internal/platform-integration/blog-posts/301/sync/csdn", {
        method: "DELETE", headers: { "content-type": "application/json", "x-dinqor-service-token": token },
        body: JSON.stringify({ userId: 42, postId: 301, externalId: "301" }),
      },
    ), disabled);
    assert.equal(removal.status, 200);
    assert.equal(providerCalls, 1);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("CSDN 400 keeps the provider reason for signature and payload diagnosis", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response('{"code":400,"msg":"签名校验失败"}', { status: 400 });
  try {
    const mapper = new CsdnPublicationMapper({
      PLATFORM_CSDN_API_KEY: "api-key",
      PLATFORM_CSDN_WEB_CONSOLE_SECRET: "web-secret",
    });
    await assert.rejects(
      mapper.publish({ cookie: "CSDN=private-cookie" }, input({ content: "# no images" })),
      (error) => {
        assert.ok(error instanceof CsdnProviderError);
        assert.equal(error.sessionExpired, false);
        assert.match(error.message, /HTTP 400/);
        assert.match(error.message, /签名校验失败/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("CSDN daily save quota is reported as a quota, not as an outage", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response('{"code":400300001,"msg":"今天发表文章数量已达到限制的3篇。"}', { status: 400 });
  try {
    const mapper = new CsdnPublicationMapper({
      PLATFORM_CSDN_API_KEY: "api-key",
      PLATFORM_CSDN_WEB_CONSOLE_SECRET: "web-secret",
    });
    await assert.rejects(
      mapper.publish({ cookie: "CSDN=private-cookie" }, input({ content: "# no images" })),
      (error) => {
        assert.ok(error instanceof CsdnProviderError);
        assert.equal(error.sessionExpired, false);
        assert.match(error.message, /每天 3 篇/);
        assert.doesNotMatch(error.message, /暂不可用/);
        return true;
      },
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("CSDN draft delivery asks the console for a draft and links to the editor", async () => {
  const previousFetch = globalThis.fetch;
  let saveBody;
  globalThis.fetch = async (_url, init) => {
    saveBody = JSON.parse(init.body);
    // 草稿态控制台不回 url，只回 article_id。
    return Response.json({ code: 200, data: { article_id: "303" } });
  };
  try {
    const mapper = new CsdnPublicationMapper({ PLATFORM_CSDN_API_KEY: "key", PLATFORM_CSDN_WEB_CONSOLE_SECRET: "secret" });
    const result = await mapper.publish({ cookie: "CSDN=session" }, input({
      postId: 303, delivery: "draft", content: "[source](https://example.org/article)",
    }));
    assert.equal(saveBody.status, 2);
    assert.equal(saveBody.content.trim(), '<p><a href="https://example.org/article">source</a></p>');
    assert.equal(result.externalId, "303");
    assert.equal(result.delivery, "draft");
    assert.equal(result.url, "https://mp.csdn.net/mp_blog/creation/editor/303");
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("CSDN publish delivery still sends status 0 so drafts never leak as public articles", async () => {
  const previousFetch = globalThis.fetch;
  let saveBody;
  globalThis.fetch = async (_url, init) => {
    saveBody = JSON.parse(init.body);
    return Response.json({ code: 200, data: { article_id: "304", url: "https://blog.csdn.net/alice/article/details/304" } });
  };
  try {
    const mapper = new CsdnPublicationMapper({ PLATFORM_CSDN_API_KEY: "key", PLATFORM_CSDN_WEB_CONSOLE_SECRET: "secret" });
    const result = await mapper.publish({ cookie: "CSDN=session" }, input({ postId: 304, delivery: "published" }));
    assert.equal(saveBody.status, 0);
    assert.equal(result.delivery, "published");
    assert.equal(result.url, "https://blog.csdn.net/alice/article/details/304");
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("CSDN draft delivery ignores the public url the console echoes back", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({ code: 200, data: { article_id: "305", url: "https://blog.csdn.net/alice/article/details/305" } });
  try {
    const mapper = new CsdnPublicationMapper({ PLATFORM_CSDN_API_KEY: "key", PLATFORM_CSDN_WEB_CONSOLE_SECRET: "secret" });
    const result = await mapper.publish({ cookie: "CSDN=session" }, input({
      postId: 305, delivery: "draft", content: "# no images",
    }));
    // 草稿未公开，公开详情页对它是死链；只能给控制台编辑器。
    assert.equal(result.url, "https://mp.csdn.net/mp_blog/creation/editor/305");
  } finally {
    globalThis.fetch = previousFetch;
  }
});
