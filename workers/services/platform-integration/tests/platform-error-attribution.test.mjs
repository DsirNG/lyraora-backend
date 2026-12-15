import assert from "node:assert/strict";
import test from "node:test";
import { CsdnPublicationMapper } from "../.test-build/mappers/csdn-publication-mapper.js";
import { JuejinCatalogMapper } from "../.test-build/mappers/juejin-catalog-mapper.js";
import { JuejinCatalogProviderError } from "../.test-build/interfaces/juejin-catalog-port.js";
import { CsdnProviderError } from "../.test-build/interfaces/csdn-publication-port.js";
import { JuejinPublicationService } from "../.test-build/services/juejin-publication-service.js";
import { PlatformCredentialError } from "../.test-build/services/platform-credential-service.js";

const juejinCredential = { cookie: "sessionid=abc", csrfToken: "csrf", aid: "2608", uuid: "uuid-1" };
const draftInput = {
  title: "Title", briefContent: "brief", markdownContent: "# body",
  categoryId: "6809637767543259144", tagIds: [], coverImage: "",
};

async function withFetch(handler, run) {
  const previous = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await run();
  } finally {
    globalThis.fetch = previous;
  }
}

test("a timed-out platform write reports the timeout instead of a generic failure", async () => {
  const timeout = new Error("The operation was aborted due to timeout");
  timeout.name = "TimeoutError";
  await withFetch(async () => { throw timeout; }, async () => {
    const mapper = new JuejinCatalogMapper({});
    await assert.rejects(
      mapper.createDraft(juejinCredential, draftInput),
      (error) => error instanceof JuejinCatalogProviderError
        && error.sessionExpired === false
        && error.message === "掘金接口响应超时",
    );
  });

  await withFetch(async () => { throw new TypeError("fetch failed"); }, async () => {
    const mapper = new JuejinCatalogMapper({});
    await assert.rejects(
      mapper.publishDraft(juejinCredential, "123"),
      (error) => error instanceof JuejinCatalogProviderError
        && error.message === "掘金接口暂时无法连接",
    );
  });
});

test("a rejected platform write keeps the provider status in its reason", async () => {
  await withFetch(async () => new Response('{"err_no":1}', { status: 400 }), async () => {
    const mapper = new JuejinCatalogMapper({});
    await assert.rejects(
      mapper.createDraft(juejinCredential, draftInput),
      (error) => error instanceof JuejinCatalogProviderError
        && error.sessionExpired === false
        && /HTTP 400/.test(error.message),
    );
  });

  await withFetch(async () => new Response('{"code":500}', { status: 500 }), async () => {
    const mapper = new CsdnPublicationMapper({
      PLATFORM_CSDN_ACCOUNT_API_KEY: "key",
      PLATFORM_CSDN_ACCOUNT_API_SECRET: "secret",
    });
    await assert.rejects(
      mapper.getCurrentAccount({ cookie: "sessionid=abc" }),
      (error) => error instanceof CsdnProviderError
        && error.sessionExpired === false
        && /HTTP 500/.test(error.message),
    );
  });
});

test("the publish service surfaces the provider reason to the caller", async () => {
  const service = new JuejinPublicationService(
    { async require() { return { cookie: "sessionid=abc" }; } },
    {
      async ensureFresh() {},
      async resolveCategoryId() { return "6809637767543259144"; },
      async resolveTagId() { return null; },
    },
    {
      async createDraft() { throw new JuejinCatalogProviderError(false, "掘金接口响应超时"); },
      async publishDraft() { return "1"; },
      async searchTags() { return []; },
    },
  );
  await assert.rejects(
    service.publish({
      userId: 42, postId: 301,
      post: { id: 301, title: "T", summary: "", content: "body", category: null, categoryName: null, coverImage: null, tags: [] },
    }),
    (error) => error instanceof PlatformCredentialError
      && error.status === 503
      && error.message === "掘金发布服务暂不可用：掘金接口响应超时",
  );
});
