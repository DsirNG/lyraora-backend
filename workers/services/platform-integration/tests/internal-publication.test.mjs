import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { handleInternalPublicationRequest } from "../.test-build/controllers/platform-internal-publication-controller.js";
import { PlatformCredentialError } from "../.test-build/services/platform-credential-service.js";

const CALLER_MAPPER = fileURLToPath(new URL(
  "../../../services/content-automation/src/mappers/platform-integration-publication-mapper.ts", import.meta.url));

const ENV = {
  INTERNAL_SERVICE_TOKEN: "internal-token",
  PLATFORM_CSDN_API_KEY: "csdn-api-key",
  PLATFORM_CSDN_WEB_CONSOLE_SECRET: "csdn-console-secret",
  PLATFORM_CSDN_ACCOUNT_API_KEY: "csdn-account-key",
  PLATFORM_CSDN_ACCOUNT_API_SECRET: "csdn-account-secret",
};

function services(overrides = {}) {
  const calls = [];
  return {
    calls,
    value: {
      csdn: { async publish(input) { calls.push(["csdn", input]); return { platform: "csdn", externalId: "csdn-9", url: "https://blog.csdn.net/x/9" }; } },
      juejin: { async publish(input) { calls.push(["juejin", input]); return { platform: "juejin", externalId: "juejin-9", url: "https://juejin.cn/post/9" }; } },
      wechat: {
        async publish(input) {
          calls.push(["wechat_mp", input]);
          return { platform: "wechat_mp", externalId: "draft-9", url: null, draftAction: "created", coverSource: "post_cover" };
        },
      },
      ...overrides,
    },
  };
}

function request(platform, body, { token = "internal-token", postId = 42 } = {}) {
  return new Request(`https://platform.test/internal/platform-integration/blog-posts/${postId}/sync/${platform}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { "x-dinqor-service-token": token } : {}) },
    body: JSON.stringify(body),
  });
}

const article = {
  id: 42,
  title: "标题",
  summary: "摘要",
  content: "# 正文",
  category: "backend",
  categoryName: "后端",
  coverImage: "https://cdn.test/cover.png",
  tags: ["java", "架构"],
};

test("internal publication rejects callers without the service token", async () => {
  const fixture = services();
  const response = await handleInternalPublicationRequest(
    request("csdn", { userId: 7, post: article }, { token: null }), ENV, fixture.value,
  );
  assert.equal(response.status, 401);
  assert.equal(fixture.calls.length, 0);
});

test("internal publication ignores paths it does not own", async () => {
  const fixture = services();
  const response = await handleInternalPublicationRequest(
    new Request("https://platform.test/internal/platform-integration/blog-posts/42/sync/weibo", { method: "POST" }),
    ENV, fixture.value,
  );
  assert.equal(response, null);
});

test("internal publication refuses a platform whose publishing is disabled", async () => {
  const fixture = services();
  const response = await handleInternalPublicationRequest(
    request("csdn", { userId: 7, post: article }),
    { ...ENV, PLATFORM_CSDN_PUBLISHING_ENABLED: "false" },
    fixture.value,
  );
  assert.equal(response.status, 409);
  assert.match((await response.json()).message, /发布已停用/);
  assert.equal(fixture.calls.length, 0);
});

test("internal publication refuses a platform with missing business keys", async () => {
  const fixture = services();
  const response = await handleInternalPublicationRequest(
    request("csdn", { userId: 7, post: article }),
    { INTERNAL_SERVICE_TOKEN: "internal-token" },
    fixture.value,
  );
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.match(body.message, /缺少/);
  assert.deepEqual(body.data.missingKeys, [
    "PLATFORM_CSDN_API_KEY",
    "PLATFORM_CSDN_WEB_CONSOLE_SECRET",
  ]);
  assert.equal(fixture.calls.length, 0);
});

test("CSDN publishes with only the two required keys; account keys fall back", async () => {
  const fixture = services();
  const minimalEnv = {
    INTERNAL_SERVICE_TOKEN: "internal-token",
    PLATFORM_CSDN_API_KEY: "csdn-api-key",
    PLATFORM_CSDN_WEB_CONSOLE_SECRET: "csdn-console-secret",
  };
  const response = await handleInternalPublicationRequest(
    request("csdn", { userId: 7, post: article }), minimalEnv, fixture.value,
  );
  assert.equal(response.status, 200);
  assert.equal(fixture.calls[0][0], "csdn");
});

test("publishing stays on unless the switch is literally false", async () => {
  const fixture = services();
  const response = await handleInternalPublicationRequest(
    request("juejin", { userId: 7, post: article }),
    { ...ENV, PLATFORM_JUEJIN_PUBLISHING_ENABLED: "TRUE" },
    fixture.value,
  );
  assert.equal(response.status, 200);
  assert.equal(fixture.calls[0][0], "juejin");
});

test("internal publication dispatches CSDN with the article payload", async () => {
  const fixture = services();
  const response = await handleInternalPublicationRequest(request("csdn", { userId: 7, post: article }), ENV, fixture.value);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(body, { platform: "csdn", externalId: "csdn-9", url: "https://blog.csdn.net/x/9" });
  assert.deepEqual(fixture.calls[0], ["csdn", {
    userId: 7, postId: 42, title: "标题", summary: "摘要", content: "# 正文",
    category: "backend", coverImage: "https://cdn.test/cover.png", tags: ["java", "架构"],
  }]);
});

test("internal publication forwards Juejin category and tag options", async () => {
  const fixture = services();
  const response = await handleInternalPublicationRequest(request("juejin", {
    userId: 7, post: article, juejinCategoryId: "6809637767543259144", juejinTagIds: ["6809640407484334093"],
  }), ENV, fixture.value);
  assert.equal(response.status, 200);
  const [, input] = fixture.calls[0];
  assert.equal(input.categoryId, "6809637767543259144");
  assert.deepEqual(input.tagIds, ["6809640407484334093"]);
  assert.equal(input.post.categoryName, "后端");
  assert.equal(input.post.id, 42);
});

test("internal publication maps the previous external id to the WeChat draft media id", async () => {
  const fixture = services();
  const response = await handleInternalPublicationRequest(request("wechat_mp", {
    userId: 7, post: article, existingExternalId: "media-1",
  }), ENV, fixture.value);
  const body = await response.json();
  assert.equal(body.platform, "wechat_mp");
  assert.equal(body.draftAction, "created");
  assert.equal(body.coverSource, "post_cover");
  assert.equal(fixture.calls[0][1].existingDraftMediaId, "media-1");
});

test("internal publication rejects an article without a title or body", async () => {
  const fixture = services();
  const response = await handleInternalPublicationRequest(request("csdn", {
    userId: 7, post: { ...article, title: "   " },
  }), ENV, fixture.value);
  assert.equal(response.status, 400);
  assert.equal(fixture.calls.length, 0);
});

test("internal publication forwards the platform credential status instead of masking it", async () => {
  const fixture = services({
    csdn: {
      async publish() {
        throw new PlatformCredentialError(409, "CSDN 授权已失效，请重新授权");
      },
    },
  });
  const response = await handleInternalPublicationRequest(request("csdn", { userId: 7, post: article }), ENV, fixture.value);
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.message, "CSDN 授权已失效，请重新授权");
  assert.equal(body.data.outcomeUnknown, false);
});

test("internal publication forwards a quota code so callers do not read it as an outage", async () => {
  const fixture = services({
    csdn: {
      async publish() {
        throw new PlatformCredentialError(429, "CSDN 今日保存数量已达上限（每天 3 篇），请明天再试", false, "CSDN_DAILY_LIMIT");
      },
    },
  });
  const response = await handleInternalPublicationRequest(request("csdn", { userId: 7, post: article }), ENV, fixture.value);
  assert.equal(response.status, 429);
  const body = await response.json();
  assert.equal(body.data.code, "CSDN_DAILY_LIMIT");
  assert.equal(body.data.outcomeUnknown, false);
});

test("internal publication flags unknown outcomes when the platform fails without a typed error", async () => {
  const fixture = services({
    csdn: { async publish() { throw new Error("socket hang up"); } },
  });
  const response = await handleInternalPublicationRequest(request("csdn", { userId: 7, post: article }), ENV, fixture.value);
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.data.outcomeUnknown, true);
});

test("the callback route matches the URL and payload the Content ledger builds", async () => {
  const source = readFileSync(CALLER_MAPPER, "utf8");
  const template = source.match(/`(\/internal\/platform-integration\/blog-posts\/[^`]*)`/);
  assert.ok(template, "the ledger must build the callback URL from one template literal");

  for (const platform of ["csdn", "juejin", "wechat_mp"]) {
    const path = template[1]
      .replace("${input.postId}", "42")
      .replace("${input.platform}", platform);
    assert.doesNotMatch(path, /\$\{/, "the callback URL template changed shape");
    const fixture = services();
    const response = await handleInternalPublicationRequest(
      new Request(`https://platform.test${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-dinqor-service-token": "internal-token" },
        body: JSON.stringify({ userId: 7, post: article }),
      }), ENV, fixture.value,
    );
    assert.ok(response, `${path} is not routed by the platform integration worker`);
    assert.equal(response.status, 200, `${path} must reach ${platform} publishing`);
    assert.equal(fixture.calls[0][0], platform);
  }

  // The caller's article projection must keep every field this route reads.
  const projection = source.match(/post:\s*\{([^}]*)\}/);
  assert.ok(projection, "the ledger must send the article as one post projection");
  for (const key of ["id", "title", "summary", "content", "category", "categoryName", "coverImage", "tags"]) {
    assert.match(projection[1], new RegExp(`\\b${key}\\s*:`), `the post projection dropped ${key}`);
  }
});
