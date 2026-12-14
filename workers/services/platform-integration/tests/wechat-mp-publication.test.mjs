import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { D1PlatformCredentialMapper } from "../.test-build/mappers/d1-platform-credential-mapper.js";
import { D1WechatMpWebhookMapper } from "../.test-build/mappers/d1-wechat-mp-webhook-mapper.js";
import { CoreWechatAiReplyMapper } from "../.test-build/mappers/core-wechat-ai-reply-mapper.js";
import { WechatMpPublicationMapper, renderWechatMpHtml } from "../.test-build/mappers/wechat-mp-publication-mapper.js";
import { PlatformCredentialService } from "../.test-build/services/platform-credential-service.js";
import { PlatformConnectionService } from "../.test-build/services/platform-connection-service.js";
import { WechatMpService } from "../.test-build/services/wechat-mp-service.js";
import { handleWechatMpRequest } from "../.test-build/controllers/wechat-mp-controller.js";

async function createFixture(context, envOverrides = {}, fetcher = fetch, aiReplyPort = undefined) {
  const db = new DatabaseSync(":memory:");
  context.after(() => db.close());
  for (const name of [
    "0001_platform_credentials.sql",
    "0007_expand_platform_credential_platforms.sql",
    "0008_platform_account_profile.sql",
    "0014_wechat_mp_webhook.sql",
  ]) {
    db.exec(await readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
  }
  const binding = {
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        bind(...values) {
          return {
            async first() { return statement.get(...values) ?? null; },
            async all() { return { results: statement.all(...values) }; },
            async run() {
              const result = statement.run(...values);
              return { success: true, meta: { changes: Number(result.changes) } };
            },
          };
        },
      };
    },
  };
  const env = {
    DB: binding,
    PLATFORM_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
    WECHAT_MP_EGRESS_IP: "101.33.246.103",
    ...envOverrides,
  };
  const credentials = new PlatformCredentialService(
    new D1PlatformCredentialMapper(binding),
    env.PLATFORM_CREDENTIAL_ENCRYPTION_KEY,
  );
  const webhooks = new D1WechatMpWebhookMapper(binding);
  const port = new WechatMpPublicationMapper(env, fetcher);
  const service = new WechatMpService(credentials, port, webhooks, env, aiReplyPort);
  return { db, env, credentials, webhooks, port, service };
}

function signWechat(token, timestamp, nonce) {
  return createHash("sha1").update([token, timestamp, nonce].sort().join("")).digest("hex");
}

test("WeChat MP config masks secrets, coerces personal accounts to draft, and isolates owners", async (context) => {
  const { service, credentials } = await createFixture(context);
  const putRes = await handleWechatMpRequest(new Request("https://platform.test/api/publishing/wechat_mp/config", {
    method: "PUT",
    headers: { "x-user-id": "42", "content-type": "application/json" },
    body: JSON.stringify({
      appId: "wx8fb8580b51eada51",
      appSecret: "abcdef0123456789abcdef0123456789",
      accountNickname: "因可-DinQor",
      accountType: "personal",
      integrationMode: "publish_only",
      publishAction: "freepublish",
    }),
  }), service);
  assert.equal(putRes.status, 200);
  const saved = (await putRes.json()).data;
  assert.equal(saved.configured, true);
  assert.equal(saved.appId, "wx8fb8580b51eada51");
  assert.equal(saved.secretConfigured, true);
  assert.equal(saved.secretHint, "abcd••••6789");
  assert.equal(saved.accountType, "personal");
  assert.equal(saved.publishAction, "draft");
  assert.equal(saved.egressIp, "101.33.246.103");
  assert.ok(!JSON.stringify(saved).includes("abcdef0123456789abcdef0123456789"));

  // Updating mode without re-entering AppSecret retains the saved secret.
  const modeUpdate = await service.saveConfig(42, {
    appId: "wx8fb8580b51eada51",
    accountNickname: "因可-DinQor",
    accountType: "personal",
    integrationMode: "publish_and_reply",
    callbackToken: "dinqorToken123",
    autoReplyText: "感谢关注因可-DinQor！",
  }, "https://platform.test");
  assert.equal(modeUpdate.integrationMode, "publish_and_reply");
  assert.equal(modeUpdate.callbackTokenConfigured, true);
  assert.ok(!JSON.stringify(modeUpdate).includes("dinqorToken123"));

  // Another user cannot see or claim the same AppID.
  const otherGet = await service.getConfig(99, "https://platform.test");
  assert.equal(otherGet.configured, false);
  await assert.rejects(
    service.saveConfig(99, {
      appId: "wx8fb8580b51eada51",
      appSecret: "11112222333344445555666677778888",
    }, "https://platform.test"),
    (error) => error.status === 409,
  );
  assert.equal((await credentials.status(42, "wechat_mp")).status, "AUTHORIZED");
});

test("Aliyun WeChat proxy forwards secret header only to custom proxy and maps 40164 IP whitelist errors", async (context) => {
  const seen = [];
  const { service } = await createFixture(
    context,
    {
      WECHAT_MP_API_BASE_URL: "https://wx-proxy.dinqor.cn",
      WECHAT_MP_PROXY_TOKEN: "internal-aliyun-proxy-secret",
    },
    async (input, init = {}) => {
      const url = new URL(input);
      seen.push({ url: url.href, headers: new Headers(init.headers) });
      if (seen.length === 1) {
        return Response.json({ errcode: 40164, errmsg: "invalid ip 1.2.3.4, not in whitelist" });
      }
      return Response.json({ access_token: "stable-token-ok", expires_in: 7200 });
    },
  );

  await service.saveConfig(42, {
    appId: "wx8fb8580b51eada51",
    appSecret: "abcdef0123456789abcdef0123456789",
    accountNickname: "因可-DinQor",
  }, "https://platform.test");

  const connection = new PlatformConnectionService(
    service.credentials,
    { async getCurrentAccount() { throw new Error("unused"); } },
    service,
  );
  await assert.rejects(
    connection.testConnection(42, "wechat_mp"),
    (error) => error.status === 409 && /IP 白名单/.test(error.message),
  );
  assert.equal(seen[0].url, "https://wx-proxy.dinqor.cn/cgi-bin/stable_token");
  assert.equal(seen[0].headers.get("x-wechat-proxy-token"), "internal-aliyun-proxy-secret");

  const okProfile = await connection.testConnection(42, "wechat_mp");
  assert.equal(okProfile.nickname, "因可-DinQor");
  assert.equal(okProfile.username, "wx8fb8580b51eada51");
  assert.ok(okProfile.verifiedAt);
});

test("personal account sync uploads inline images, generates fallback cover, and stops at draft/add", async (context) => {
  const wechatCalls = [];
  const { service } = await createFixture(context, {}, async (input, init = {}) => {
    const url = new URL(input);
    wechatCalls.push({ pathname: url.pathname, search: url.search, init });
    if (url.hostname === "cdn.example.com") {
      return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });
    }
    if (url.pathname === "/cgi-bin/stable_token") {
      assert.equal(new Headers(init.headers).get("x-wechat-proxy-token"), null);
      return Response.json({ access_token: "wx-token-1", expires_in: 7200 });
    }
    if (url.pathname === "/cgi-bin/media/uploadimg") {
      return Response.json({ url: "https://mmbiz.qpic.cn/mmbiz_png/uploaded/0" });
    }
    if (url.pathname === "/cgi-bin/material/add_material") {
      return Response.json({ media_id: "thumb-media-101" });
    }
    if (url.pathname === "/cgi-bin/draft/add") {
      const payload = JSON.parse(init.body);
      assert.equal(payload.articles.length, 1);
      assert.equal(payload.articles[0].thumb_media_id, "thumb-media-101");
      assert.match(payload.articles[0].content, /https:\/\/mmbiz\.qpic\.cn\/mmbiz_png\/uploaded\/0/);
      assert.match(payload.articles[0].content, /参考链接/);
      return Response.json({ media_id: "draft-media-888" });
    }
    throw new Error(`Unexpected call: ${url.href}`);
  });

  await service.saveConfig(42, {
    appId: "wx8fb8580b51eada51",
    appSecret: "abcdef0123456789abcdef0123456789",
    accountNickname: "因可-DinQor",
    accountType: "personal",
  }, "https://platform.test");

  const syncRes = await handleWechatMpRequest(new Request(
    "https://platform.test/internal/platform-integration/blog-posts/81/sync/wechat_mp",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        userId: 42,
        postId: 81,
        post: {
          id: 81,
          title: "微信公众号自动化排版实战",
          summary: "将站内 Markdown 自动转为内联样式并推入草稿箱",
          content: "## 核心流程\n\n包含外链 [官方文档](https://developers.weixin.qq.com/doc/) 与插图：\n\n![架构图](https://cdn.example.com/arch.png)\n\n```ts\nconst ok = true;\n```",
          category: "backend",
          categoryName: "后端技术",
          coverImage: null,
          tags: ["wechat"],
        },
      }),
    },
  ), service);

  assert.equal(syncRes.status, 200);
  assert.deepEqual(await syncRes.json(), {
    platform: "wechat_mp",
    externalId: "draft-media-888",
    url: "https://mp.weixin.qq.com/",
    delivery: "draft",
    coverSource: "inline_image",
    draftAction: "created",
    inlineImageCount: 1,
    inlineImageUploadedCount: 1,
  });
  assert.equal(wechatCalls.some((item) => item.pathname === "/cgi-bin/freepublish/submit"), false);
});

test("verified account with freepublish enabled submits the created draft for publication", async (context) => {
  const paths = [];
  const { service } = await createFixture(context, {}, async (input) => {
    const url = new URL(input);
    paths.push(url.pathname);
    if (url.pathname === "/cgi-bin/stable_token") return Response.json({ access_token: "wx-token-2" });
    if (url.pathname === "/cgi-bin/material/add_material") return Response.json({ media_id: "thumb-2" });
    if (url.pathname === "/cgi-bin/draft/add") return Response.json({ media_id: "draft-2" });
    if (url.pathname === "/cgi-bin/freepublish/submit") return Response.json({ errcode: 0, publish_id: "pub-9001" });
    throw new Error(`Unexpected path: ${url.pathname}`);
  });

  await service.saveConfig(42, {
    appId: "wx8fb8580b51eada51",
    appSecret: "abcdef0123456789abcdef0123456789",
    accountType: "verified",
    publishAction: "freepublish",
  }, "https://platform.test");

  const result = await service.publish({
    userId: 42,
    postId: 9,
    title: "认证号直发测试",
    summary: "摘要",
    content: "正文内容",
    category: null,
    coverImage: null,
    tags: [],
  });
  assert.deepEqual(result, {
    platform: "wechat_mp",
    externalId: "pub-9001",
    url: "https://mp.weixin.qq.com/",
    delivery: "published",
    coverSource: "fallback",
    draftAction: "created",
    inlineImageCount: 0,
    inlineImageUploadedCount: 0,
  });
  assert.deepEqual(paths, [
    "/cgi-bin/stable_token",
    "/cgi-bin/material/add_material",
    "/cgi-bin/draft/add",
    "/cgi-bin/freepublish/submit",
  ]);
});

test("webhook mode switch blocks callbacks in publish_only mode and replies in publish_and_reply mode", async (context) => {
  const { service } = await createFixture(context);
  await service.saveConfig(42, {
    appId: "wx8fb8580b51eada51",
    appSecret: "abcdef0123456789abcdef0123456789",
    integrationMode: "publish_only",
  }, "https://platform.test");

  const blocked = await handleWechatMpRequest(
    new Request("https://platform.test/api/wechat-mp/webhook/wx8fb8580b51eada51?signature=aa&timestamp=1&nonce=2&echostr=hi"),
    service,
  );
  assert.equal(blocked.status, 404);

  await service.saveConfig(42, {
    appId: "wx8fb8580b51eada51",
    integrationMode: "publish_and_reply",
    callbackToken: "myCallbackToken9",
    autoReplyText: "你好，这是自动回复！",
  }, "https://platform.test");

  const timestamp = "1796615000";
  const nonce = "nonce88";
  const sig = signWechat("myCallbackToken9", timestamp, nonce);

  const badSig = await handleWechatMpRequest(
    new Request(`https://platform.test/api/wechat-mp/webhook/wx8fb8580b51eada51?signature=${"0".repeat(40)}&timestamp=${timestamp}&nonce=${nonce}&echostr=echo_ok`),
    service,
  );
  assert.equal(badSig.status, 403);

  const handshake = await handleWechatMpRequest(
    new Request(`https://platform.test/api/wechat-mp/webhook/wx8fb8580b51eada51?signature=${sig}&timestamp=${timestamp}&nonce=${nonce}&echostr=echo_ok`),
    service,
  );
  assert.equal(handshake.status, 200);
  assert.equal(await handshake.text(), "echo_ok");

  const messageRes = await handleWechatMpRequest(
    new Request(`https://platform.test/api/wechat-mp/webhook/wx8fb8580b51eada51?signature=${sig}&timestamp=${timestamp}&nonce=${nonce}`, {
      method: "POST",
      headers: { "content-type": "application/xml" },
      body: `<xml><ToUserName><![CDATA[gh_4678e6ebaa9f]]></ToUserName><FromUserName><![CDATA[openid_user_1]]></FromUserName><CreateTime>1796615000</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[你好]]></Content></xml>`,
    }),
    service,
  );
  assert.equal(messageRes.status, 200);
  const xmlReply = await messageRes.text();
  assert.match(xmlReply, /<ToUserName><!\[CDATA\[openid_user_1\]\]><\/ToUserName>/);
  assert.match(xmlReply, /你好，这是自动回复！/);
});

test("renderWechatMpHtml escapes raw HTML and blocks private/localhost image URLs", () => {
  const html = renderWechatMpHtml(
    "<script>alert(1)</script>\n\n![ssrf](http://127.0.0.1:8080/secret.png)",
    new Map([["http://127.0.0.1:8080/secret.png", "https://mmbiz.qpic.cn/never"]]),
  );
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(!html.includes("mmbiz.qpic.cn/never"));
});

test("WeChat AI reply answers follower text messages, strips Markdown, charges tokens, deduplicates retries, and falls back on insufficient balance", async (context) => {
  let modelCalls = 0;
  let balanceAvailable = true;
  const charges = [];
  const coreEnv = {
    CORE_SERVICE_URL: "https://core.example",
    CORE_SERVICE_TOKEN: "core-internal-token",
    CORE_SERVICE: {
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/internal/agent/billing/ensure-available") {
          return balanceAvailable
            ? Response.json({ code: 200, message: "success", data: null })
            : Response.json({ code: 402, message: "积分不足" }, { status: 402 });
        }
        if (url.pathname === "/internal/agent/model-config") {
          return Response.json({
            managed: true,
            candidates: [{
              providerId: 1,
              baseUrl: "https://llm.example/v1",
              apiKey: "sk-test",
              model: "gpt-5.6-terra",
              apiStyle: "CHAT_COMPLETIONS",
            }],
          });
        }
        if (url.pathname === "/internal/agent/billing/charge-tokens") {
          charges.push(await request.json());
          return Response.json({ code: 200, message: "success", data: null });
        }
        throw new Error(`Unexpected Core call: ${url.pathname}`);
      },
    },
  };
  const llmFetcher = async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "llm.example" && url.pathname === "/v1/chat/completions") {
      modelCalls += 1;
      return Response.json({
        choices: [{ message: { content: "**你好！** 我是 `因可` 的智能助手，很高兴为你解答公众号技术问题。" } }],
        usage: { prompt_tokens: 80, completion_tokens: 24, prompt_tokens_details: { cached_tokens: 10 } },
      });
    }
    throw new Error(`Unexpected fetch: ${url.href}`);
  };
  const aiMapper = new CoreWechatAiReplyMapper(coreEnv, llmFetcher);
  const { service } = await createFixture(context, coreEnv, llmFetcher, aiMapper);

  const saved = await service.saveConfig(42, {
    appId: "wx8fb8580b51eada51",
    appSecret: "abcdef0123456789abcdef0123456789",
    accountNickname: "因可-DinQor",
    integrationMode: "publish_and_reply",
    callbackToken: "myCallbackToken9",
    autoReplyText: "默认兜底欢迎语",
    aiReplyEnabled: true,
    aiReplyPrompt: "专注于前端与 Cloudflare 架构技术答疑。",
  }, "https://platform.test");
  assert.equal(saved.aiReplyEnabled, true);
  assert.equal(saved.aiReplyPrompt, "专注于前端与 Cloudflare 架构技术答疑。");

  const timestamp = "1796615500";
  const nonce = "nonceAi1";
  const sig = signWechat("myCallbackToken9", timestamp, nonce);
  const makeWebhookPost = (msgId, content) => new Request(
    `https://platform.test/api/wechat-mp/webhook/wx8fb8580b51eada51?signature=${sig}&timestamp=${timestamp}&nonce=${nonce}`,
    {
      method: "POST",
      headers: { "content-type": "application/xml" },
      body: `<xml><ToUserName><![CDATA[gh_4678e6ebaa9f]]></ToUserName><FromUserName><![CDATA[openid_fan_9]]></FromUserName><CreateTime>1796615500</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[${content}]]></Content><MsgId>${msgId}</MsgId></xml>`,
    },
  );

  const firstRes = await handleWechatMpRequest(makeWebhookPost("9900112233", "请问如何入门 Cloudflare Workers？"), service);
  assert.equal(firstRes.status, 200);
  const firstXml = await firstRes.text();
  assert.match(firstXml, /你好！ 我是 因可 的智能助手/);
  assert.doesNotMatch(firstXml, /\*\*/);
  assert.equal(modelCalls, 1);
  assert.equal(charges.length, 1);
  assert.equal(charges[0].userId, 42);
  assert.equal(charges[0].bizType, "wechat-mp-reply");
  assert.equal(charges[0].bizKey, "wechat-mp-msg:wx8fb8580b51eada51:9900112233");

  // Duplicate WeChat webhook retry with the same MsgId reuses the cached reply without double-charging.
  const retryRes = await handleWechatMpRequest(makeWebhookPost("9900112233", "请问如何入门 Cloudflare Workers？"), service);
  assert.equal(retryRes.status, 200);
  assert.match(await retryRes.text(), /你好！ 我是 因可 的智能助手/);
  assert.equal(modelCalls, 1);
  assert.equal(charges.length, 1);

  // When points are exhausted, AI reply gracefully falls back to autoReplyText within WeChat's 5s window.
  balanceAvailable = false;
  const fallbackRes = await handleWechatMpRequest(makeWebhookPost("9900112299", "积分用完了怎么办？"), service);
  assert.equal(fallbackRes.status, 200);
  assert.match(await fallbackRes.text(), /默认兜底欢迎语/);
  assert.equal(modelCalls, 1);
});

test("WechatMpPublicationMapper invokes fetch without leaking class instance as this (workerd WebIDL brand safety)", async () => {
  const strictWorkerdFetch = async function (_input, _init) {
    if (this !== undefined && this !== globalThis) {
      throw new TypeError("Illegal invocation: function called with incorrect this reference");
    }
    return Response.json({ access_token: "strict-workerd-token" });
  };
  const mapper = new WechatMpPublicationMapper(
    { WECHAT_MP_API_BASE_URL: "https://api-ppt.dsircity.top", WECHAT_MP_PROXY_TOKEN: "proxy-secret" },
    strictWorkerdFetch,
  );
  await mapper.verifyAccessToken("wx8fb8580b51eada51", "abcdef0123456789abcdef0123456789");
});

test("WechatMpPublicationMapper signs private Aliyun OSS cover downloads instead of falling back to blank cover", async (context) => {
  let sawOssAuthHeader = false;
  let uploadedCoverBytes = 0;
  const fakePng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const { service } = await createFixture(context, {
    WECHAT_MP_API_BASE_URL: "https://api-ppt.dsircity.top",
    WECHAT_MP_PROXY_TOKEN: "proxy-secret-token",
    ALIYUN_OSS_BUCKET: "dinqor",
    ALIYUN_OSS_ENDPOINT: "oss-cn-beijing.aliyuncs.com",
    ALIYUN_OSS_REGION: "cn-beijing",
    ALIYUN_OSS_ACCESS_KEY_ID: "test-ak",
    ALIYUN_OSS_ACCESS_KEY_SECRET: "test-sk",
  }, async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "dinqor.oss-cn-beijing.aliyuncs.com") {
      const headers = new Headers(init.headers);
      const auth = headers.get("authorization") || "";
      sawOssAuthHeader = auth.startsWith("OSS4-HMAC-SHA256 ");
      if (!sawOssAuthHeader) return new Response("AccessDenied", { status: 403 });
      return new Response(fakePng, { status: 200, headers: { "content-type": "image/png" } });
    }
    if (url.pathname === "/cgi-bin/stable_token") return Response.json({ access_token: "wx-token-oss" });
    if (url.pathname === "/cgi-bin/material/add_material") {
      const media = init.body.get("media");
      uploadedCoverBytes = media.size;
      return Response.json({ media_id: "real-oss-cover-media-id" });
    }
    if (url.pathname === "/cgi-bin/draft/add") {
      const payload = JSON.parse(init.body);
      assert.equal(payload.articles[0].thumb_media_id, "real-oss-cover-media-id");
      return Response.json({ media_id: "draft-with-oss-cover" });
    }
    throw new Error(`Unexpected fetch: ${url.href}`);
  });

  await service.saveConfig(42, {
    appId: "wx8fb8580b51eada51",
    appSecret: "abcdef0123456789abcdef0123456789",
    accountNickname: "因可-DinQor",
    accountType: "personal",
  }, "https://platform.test");

  const result = await service.publish({
    userId: 42,
    postId: 132,
    title: "AI 做完只用了几分钟",
    summary: "摘要",
    content: "正文内容",
    category: "backend",
    coverImage: "https://dinqor.oss-cn-beijing.aliyuncs.com/photos/agent/1/2026/12/cover.png",
    tags: [],
  });
  assert.equal(sawOssAuthHeader, true);
  assert.equal(uploadedCoverBytes, fakePng.byteLength);
  assert.equal(result.externalId, "draft-with-oss-cover");
});

test("existing WeChat draft is updated in place via draft/update, and recreated when it was deleted", async (context) => {
  const calls = [];
  let draftGone = false;
  const { service } = await createFixture(context, {}, async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    calls.push(url.pathname);
    if (url.pathname === "/cgi-bin/stable_token") return Response.json({ access_token: "wx-token-update" });
    if (url.pathname === "/cgi-bin/material/add_material") return Response.json({ media_id: "new-cover-media" });
    if (url.pathname === "/cgi-bin/draft/update") {
      const payload = JSON.parse(init.body);
      assert.equal(payload.media_id, "old-draft-id");
      assert.equal(payload.index, 0);
      assert.equal(payload.articles.thumb_media_id, "new-cover-media");
      return Response.json(draftGone ? { errcode: 40007, errmsg: "invalid media_id" } : { errcode: 0, errmsg: "ok" });
    }
    if (url.pathname === "/cgi-bin/draft/add") return Response.json({ media_id: "recreated-draft-id" });
    throw new Error(`Unexpected fetch: ${url.href}`);
  });
  await service.saveConfig(42, {
    appId: "wx8fb8580b51eada51",
    appSecret: "abcdef0123456789abcdef0123456789",
    accountType: "personal",
  }, "https://platform.test");
  const input = {
    userId: 42, postId: 132, title: "标题", summary: "摘要", content: "正文",
    category: null, coverImage: null, tags: [], existingDraftMediaId: "old-draft-id",
  };

  const updated = await service.publish(input);
  assert.equal(updated.externalId, "old-draft-id");
  assert.equal(calls.includes("/cgi-bin/draft/add"), false);

  calls.length = 0;
  draftGone = true;
  const recreated = await service.publish(input);
  assert.equal(recreated.externalId, "recreated-draft-id");
  assert.deepEqual(calls.filter((path) => path.startsWith("/cgi-bin/draft/")), ["/cgi-bin/draft/update", "/cgi-bin/draft/add"]);
});

test("renderWechatMpHtml renders numbered section headers, styled tables, highlight strong, and editorial captions while omitting AI footer and disclaimer alts", () => {
  const md = [
    "## 01 | 为什么全是文字显 low",
    "",
    "重点是 **视觉节奏** 与层次。",
    "",
    "> 好排版不是堆特效，而是让读者愿意滑下去。",
    "",
    "| 维度 | 纯文字 | 图文专栏 |",
    "| --- | --- | --- |",
    "| 视觉节奏 | 满屏黑字 | 章节徽标+配图+表格 |",
    "",
    "![核心流程对比图](https://cdn.example.com/flow.png)",
    "",
    "![AI 生成图片](https://cdn.example.com/generic.png)",
    "",
    "![概念动图，非产品界面](https://cdn.example.com/disclaimer.gif)",
    "",
    "参考资料[¹](https://example.com/ref-one)与[官方说明](https://example.com/ref-two)。",
  ].join("\n");
  const html = renderWechatMpHtml(md, new Map([
    ["https://cdn.example.com/flow.png", "https://mmbiz.qpic.cn/flow.png"],
    ["https://cdn.example.com/generic.png", "https://mmbiz.qpic.cn/generic.png"],
    ["https://cdn.example.com/disclaimer.gif", "https://mmbiz.qpic.cn/disclaimer.gif"],
  ]));
  assert.match(html, />01<\/span>/);
  assert.match(html, /<strong style="color:#18181b;font-weight:700;">视觉节奏<\/strong>/);
  assert.doesNotMatch(html, /border-bottom:2px solid #93c5fd/);
  assert.doesNotMatch(html, /background:#f8fafc/);
  assert.match(html, /<table style=/);
  assert.match(html, /核心流程对比图/);
  assert.match(html, /https:\/\/mmbiz\.qpic\.cn\/flow\.png/);
  assert.match(html, /\[1\] https:\/\/example\.com\/ref-one</);
  assert.match(html, /\[2\] 官方说明: https:\/\/example\.com\/ref-two</);
  assert.doesNotMatch(html, /DinQorAI|— END —/);
  assert.doesNotMatch(html, /AI 生成图片/);
  assert.doesNotMatch(html, /概念动图，非产品界面/);
});

test("renderWechatMpHtml preserves safe Agent inline styles while stripping event handlers and unsafe CSS", () => {
  const md = [
    `<p style="color:#ea580c;font-style:italic;background-image:url(https://evil.test/x.png)" onclick="alert(1)">每周二、周五更新「<strong>有下文</strong>」</p>`,
    "",
    `<img src="https://cdn.example.com/inline-html.png" alt="配图" style="display:block;width:100%;height:auto;" />`,
    "",
    `<p>来源：<a href="https://www.anything.com/docs/closure">Anything 官方关闭说明</a></p>`,
    "",
    `最后一句<span style="color:#dc2626;font-weight:700" onmouseover="xss()">重点标红</span>，以及<iframe src="https://evil.test"></iframe>。`,
  ].join("\n");
  const html = renderWechatMpHtml(md, new Map([
    ["https://cdn.example.com/inline-html.png", "https://mmbiz.qpic.cn/inline-html.png"],
  ]));
  assert.match(html, /<p style="color:#ea580c;font-style:italic">/);
  assert.match(html, /<img src="https:\/\/mmbiz\.qpic\.cn\/inline-html\.png" alt="配图" style="display:block;width:100%;height:auto" \/>/);
  assert.match(html, /\[1\] Anything 官方关闭说明: https:\/\/www\.anything\.com\/docs\/closure/);
  assert.doesNotMatch(html, /&lt;a href=/);
  assert.match(html, /<span style="color:#dc2626;font-weight:700">重点标红<\/span>/);
  assert.ok(!html.includes("onclick"));
  assert.ok(!html.includes("onmouseover"));
  assert.ok(!html.includes("evil.test/x.png"));
  assert.ok(!html.includes("<iframe"));
  assert.ok(html.includes("&lt;iframe"));
});

test("WechatMpPublicationMapper uploads inline GIF images via add_material and embeds returned url in draft HTML", async (context) => {
  const seenUrls = [];
  let draftContent = "";
  const { service } = await createFixture(context, {}, async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    seenUrls.push(url);
    if (url.includes("/cgi-bin/stable_token")) {
      return new Response(JSON.stringify({ access_token: "tok-gif" }), { status: 200 });
    }
    if (url === "https://cdn.example.com/demo.gif") {
      return new Response(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]), {
        status: 200,
        headers: { "content-type": "image/gif" },
      });
    }
    if (url.includes("/cgi-bin/material/add_material")) {
      return new Response(JSON.stringify({
        media_id: "mat-gif-1",
        url: "https://mmbiz.qpic.cn/mmbiz_gif/demo123/0",
      }), { status: 200 });
    }
    if (url.includes("/cgi-bin/draft/add")) {
      const parsed = JSON.parse(String(init?.body || "{}"));
      draftContent = parsed.articles?.[0]?.content || "";
      return new Response(JSON.stringify({ media_id: "draft-gif-1" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });

  await service.saveConfig(7, {
    appId: "wx1122334455667788",
    appSecret: "abcdef0123456789abcdef0123456789",
    accountNickname: "测试号",
    accountType: "personal",
    integrationMode: "publish_only",
    publishAction: "draft",
  }, "https://platform.test");

  const result = await service.publish({
    userId: 7,
    postId: 202,
    title: "GIF 动图测试",
    summary: "测试正文 GIF",
    content: "看这个动图：\n\n![操作演示](https://cdn.example.com/demo.gif)",
    coverImage: null,
    category: null,
    tags: [],
  });

  assert.equal(result.externalId, "draft-gif-1");
  assert.ok(!seenUrls.some((u) => u.includes("/cgi-bin/media/uploadimg")), "GIF should not hit uploadimg");
  assert.ok(seenUrls.some((u) => u.includes("/cgi-bin/material/add_material")));
  assert.match(draftContent, /https:\/\/mmbiz\.qpic\.cn\/mmbiz_gif\/demo123\/0/);
});

test("WechatMpPublicationMapper strips expired OSS query signatures before re-signing inline OSS images", async (context) => {
  const fetchedOssUrls = [];
  let draftContent = "";
  const signedInlineUrl = "https://dinqor.oss-cn-beijing.aliyuncs.com/photos/agent/1/2026/12/diagram.png?x-oss-date=20261207T100030Z&x-oss-expires=86400&x-oss-signature-version=OSS4-HMAC-SHA256&x-oss-credential=LTAI5tTest&x-oss-signature=deadbeef";
  const { service } = await createFixture(context, {
    ALIYUN_OSS_BUCKET: "dinqor",
    ALIYUN_OSS_ENDPOINT: "oss-cn-beijing.aliyuncs.com",
    ALIYUN_OSS_REGION: "cn-beijing",
    ALIYUN_OSS_ACCESS_KEY_ID: "LTAI5tTestKey",
    ALIYUN_OSS_ACCESS_KEY_SECRET: "test-oss-secret-value",
  }, async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.includes("/cgi-bin/stable_token")) {
      return new Response(JSON.stringify({ access_token: "tok-oss" }), { status: 200 });
    }
    if (url.startsWith("https://dinqor.oss-cn-beijing.aliyuncs.com/")) {
      fetchedOssUrls.push(url);
      // Aliyun OSS rejects requests that carry both URL query signature and Authorization header.
      assert.ok(!url.includes("x-oss-signature"), "must strip x-oss-signature query before Header signing");
      const headers = new Headers(init?.headers);
      assert.ok(headers.get("authorization"), "must sign with Authorization header");
      return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    if (url.includes("/cgi-bin/media/uploadimg")) {
      return new Response(JSON.stringify({ url: "https://mmbiz.qpic.cn/mmbiz_png/rehosted-oss/0" }), { status: 200 });
    }
    if (url.includes("/cgi-bin/material/add_material")) {
      return new Response(JSON.stringify({ media_id: "cover-oss-1" }), { status: 200 });
    }
    if (url.includes("/cgi-bin/draft/add")) {
      const parsed = JSON.parse(String(init?.body || "{}"));
      draftContent = parsed.articles?.[0]?.content || "";
      return new Response(JSON.stringify({ media_id: "draft-oss-1" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });

  await service.saveConfig(7, {
    appId: "wx1122334455667788",
    appSecret: "abcdef0123456789abcdef0123456789",
    accountNickname: "测试号",
    accountType: "personal",
    integrationMode: "publish_only",
    publishAction: "draft",
  }, "https://platform.test");

  const result = await service.publish({
    userId: 7,
    postId: 135,
    title: "你下班了，AI还在上班｜极简图文净版",
    summary: "测试带签名参数的正文配图",
    content: `<section style="background:#FFFFFF;">\n<p>正文段落</p>\n\n![](${signedInlineUrl})\n\n<p>后续段落</p>\n</section>`,
    coverImage: "https://dinqor.oss-cn-beijing.aliyuncs.com/photos/agent/1/2026/12/diagram.png",
    category: null,
    tags: [],
  });

  assert.equal(result.externalId, "draft-oss-1");
  assert.ok(fetchedOssUrls.length >= 1);
  assert.match(draftContent, /https:\/\/mmbiz\.qpic\.cn\/mmbiz_png\/rehosted-oss\/0/);
});

test("WechatMpPublicationMapper classifies pre-draft vs in-flight outcomeUnknown accurately, resolves Content Service Binding media, and falls back when cover exceeds WeChat size limit", async (context) => {
  let mode = "ip_whitelist";
  let coverUploadAttempts = 0;
  let contentBindingHits = 0;
  const { service } = await createFixture(context, {
    CONTENT_AUTOMATION_SERVICE: {
      async fetch(req) {
        contentBindingHits++;
        const u = new URL(req.url);
        assert.equal(u.pathname, "/api/public/blog/media/7/2026/12/big-cover.png");
        return new Response(null, {
          status: 302,
          headers: { location: "https://cdn.example.com/signed-big-cover.png" },
        });
      },
    },
  }, async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.includes("/cgi-bin/stable_token")) {
      if (mode === "ip_whitelist") {
        return Response.json({ errcode: 40164, errmsg: "invalid ip 1.2.3.4, not in whitelist" });
      }
      return Response.json({ access_token: "tok-fallback" });
    }
    if (url === "https://cdn.example.com/signed-big-cover.png") {
      return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    if (url.includes("/cgi-bin/material/add_material")) {
      coverUploadAttempts++;
      if (coverUploadAttempts === 1) {
        return Response.json({ errcode: 45001, errmsg: "media size out of limit" });
      }
      return Response.json({ media_id: "fallback-thumb-id" });
    }
    if (url.includes("/cgi-bin/draft/add")) {
      if (mode === "draft_timeout") {
        throw new Error("socket hang up");
      }
      return Response.json({ media_id: "draft-after-fallback" });
    }
    return new Response("not found", { status: 404 });
  });

  await service.saveConfig(7, {
    appId: "wx1122334455667788",
    appSecret: "abcdef0123456789abcdef0123456789",
    accountNickname: "测试号",
    accountType: "personal",
  }, "https://platform.test");

  const publishInput = {
    userId: 7,
    postId: 301,
    title: "封面降级与错误分类测试",
    summary: "摘要",
    content: "正文段落",
    coverImage: "https://api.dinqor.cn/api/public/blog/media/7/2026/12/big-cover.png",
    category: null,
    tags: [],
  };

  await assert.rejects(
    service.publish(publishInput),
    (err) => err.status === 409 && err.outcomeUnknown === false && /白名单/.test(err.message),
  );

  mode = "draft_timeout";
  await assert.rejects(
    service.publish(publishInput),
    (err) => err.status === 503 && err.outcomeUnknown === true,
  );
  assert.equal(contentBindingHits, 1, "Public media proxy URL must resolve via CONTENT_AUTOMATION_SERVICE binding");
  assert.equal(coverUploadAttempts, 2, "45001 cover rejection must retry once with fallback cover PNG");

  mode = "ok";
  coverUploadAttempts = 0;
  const succeeded = await service.publish(publishInput);
  assert.equal(succeeded.externalId, "draft-after-fallback");
  assert.equal(coverUploadAttempts, 2);
});

test("Rotated encryption key marks unreadable WeChat MP credential as EXPIRED with remembered AppID and outcomeUnknown=false on publish", async (context) => {
  const { env, service } = await createFixture(context);
  await service.saveConfig(9, {
    appId: "wx8fb8630b51eada61",
    appSecret: "abcdef0123456789abcdef0123456789",
    accountNickname: "因可-DinQor",
    accountType: "personal",
  }, "https://platform.test");

  // Simulate MASTER_ENCRYPTION_KEY rotation on the Worker by instantiating with a different 32-byte key.
  const rotatedKey = Buffer.alloc(32, 99).toString("base64");
  const rotatedCreds = new PlatformCredentialService(new D1PlatformCredentialMapper(env.DB), rotatedKey);
  const rotatedService = new WechatMpService(
    rotatedCreds,
    new WechatMpPublicationMapper({}),
    new D1WechatMpWebhookMapper(env.DB),
    {},
  );

  const cfg = await rotatedService.getConfig(9, "https://platform.test");
  assert.equal(cfg.configured, false);
  assert.equal(cfg.status, "EXPIRED");
  assert.equal(cfg.appId, "wx8fb8630b51eada61");

  await assert.rejects(
    rotatedService.publish({
      userId: 9,
      postId: 140,
      title: "AI 可以替我干活，但别替我做主",
      summary: "摘要",
      content: "正文",
      coverImage: null,
      category: null,
      tags: [],
    }),
    (err) => err.status === 503 && err.outcomeUnknown === false && /平台凭证无法读取/.test(err.message),
  );
});

test("WechatMpPublicationMapper skips uploadimg for >1MB PNGs, uploads sequentially, reuses cover media_id, and reports inline image counts", async (context) => {
  const largePng = new Uint8Array(1024 * 1024 + 512);
  largePng.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let activeWechatUploads = 0;
  let maxConcurrentWechatUploads = 0;
  let uploadimgCalls = 0;
  let addMaterialCalls = 0;
  let draftPayload = null;

  const { service } = await createFixture(context, {}, async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "cdn.example.com") {
      return new Response(largePng, { status: 200, headers: { "content-type": "image/png" } });
    }
    if (url.pathname === "/cgi-bin/stable_token") {
      return Response.json({ access_token: "tok-large-png" });
    }
    if (url.pathname === "/cgi-bin/media/uploadimg") {
      uploadimgCalls += 1;
      return Response.json({ errcode: 45001, errmsg: "media size out of limit" });
    }
    if (url.pathname === "/cgi-bin/material/add_material") {
      activeWechatUploads += 1;
      maxConcurrentWechatUploads = Math.max(maxConcurrentWechatUploads, activeWechatUploads);
      addMaterialCalls += 1;
      const callIndex = addMaterialCalls;
      await new Promise((resolve) => setTimeout(resolve, 15));
      activeWechatUploads -= 1;
      if (callIndex === 2) {
        return Response.json({ errcode: 45009, errmsg: "reach max api daily quota limit" });
      }
      return Response.json({
        media_id: `mat-large-${callIndex}`,
        url: `https://mmbiz.qpic.cn/mmbiz_png/large_${callIndex}/0`,
      });
    }
    if (url.pathname === "/cgi-bin/draft/add") {
      draftPayload = JSON.parse(String(init.body || "{}"));
      return Response.json({ media_id: "draft-large-1" });
    }
    throw new Error(`Unexpected fetch: ${url.href}`);
  });

  await service.saveConfig(7, {
    appId: "wx1122334455667788",
    appSecret: "abcdef0123456789abcdef0123456789",
    accountNickname: "测试号",
    accountType: "personal",
  }, "https://platform.test");

  const result = await service.publish({
    userId: 7,
    postId: 142,
    title: "大图正文同步回归测试",
    summary: "验证 >1MB PNG 跳过 uploadimg、串行上传与封面复用",
    content: [
      "![](https://cdn.example.com/img1.png)",
      "",
      "![](https://cdn.example.com/img2.png)",
      "",
      "![](https://cdn.example.com/img3.png)",
    ].join("\n"),
    coverImage: "https://cdn.example.com/img1.png",
    category: null,
    tags: [],
  });

  assert.equal(uploadimgCalls, 0, ">1MB PNGs must skip /cgi-bin/media/uploadimg");
  assert.equal(maxConcurrentWechatUploads, 1, "WeChat media uploads must run sequentially to avoid proxy congestion");
  assert.equal(addMaterialCalls, 3, "Cover matching an already uploaded inline image must reuse its media_id");
  assert.equal(draftPayload.articles[0].thumb_media_id, "mat-large-1");
  assert.match(draftPayload.articles[0].content, /large_1/);
  assert.match(draftPayload.articles[0].content, /large_3/);
  assert.deepEqual(result, {
    platform: "wechat_mp",
    externalId: "draft-large-1",
    url: "https://mp.weixin.qq.com/",
    delivery: "draft",
    coverSource: "post_cover",
    draftAction: "created",
    inlineImageCount: 3,
    inlineImageUploadedCount: 2,
  });
});

test("both WeChat lists recognize native picture posts, mixed bundles and missing counts", async context => {
  const {port} = await createFixture(context, {}, async input => {
    if (new URL(input).pathname === "/cgi-bin/stable_token") return Response.json({access_token:"wx"});
    const picture = {title:"外部贴图", article_type:"newspic",image_info:{image_list:[{},{}]}};
    const rows = [[picture],[{title:"文章"},picture],[{article_type:"newspic"}],[{title:"旧文章"}]];
    return Response.json({total_count:4,item:rows.map((news_item,i)=>({media_id:`m${i}`,article_id:`a${i}`,content:{news_item}}))});
  });
  for (const method of ["listDrafts","listPublished"]) {
    const page=await port[method]({appId:"wx",appSecret:"fixture",accountType:"verified"},"0",20);
    assert.deepEqual(page.records.map(r=>[r.articleType,r.imageCount]),[["newspic",2],["mixed",2],["newspic",undefined],["news",undefined]]);
  }
});

test("draft box listing maps media_id, title and update time, and pages by offset", async (context) => {
  const calls = [];
  const { service } = await createFixture(context, {}, async (input, init = {}) => {
    const url = new URL(input);
    calls.push({ pathname: url.pathname, body: init.body ? JSON.parse(init.body) : null });
    if (url.pathname === "/cgi-bin/stable_token") {
      return Response.json({ access_token: "wx-token-1", expires_in: 7200 });
    }
    if (url.pathname === "/cgi-bin/draft/batchget") {
      return Response.json({
        total_count: 25,
        item_count: 3,
        item: [
          { media_id: "media-1", update_time: 1796000000, content: { news_item: [{ title: "第一篇" }] } },
          { media_id: "media-2", update_time: 1796000100, content: { news_item: [{ title: "   " }] } },
          // 没有 media_id 的条目拿不到可操作身份，直接跳过。
          { media_id: "", content: { news_item: [{ title: "no id" }] } },
        ],
      });
    }
    throw new Error(`Unexpected call: ${url.href}`);
  });

  await service.saveConfig(42, {
    appId: "wx8fb8580b51eada51",
    appSecret: "abcdef0123456789abcdef0123456789",
    accountNickname: "因可-DinQor",
    accountType: "personal",
  }, "https://platform.test");

  const page = await service.listDrafts(42, "0", 20);
  assert.equal(page.records.length, 2);
  assert.deepEqual(page.records[0], {
    externalId: "media-1",
    title: "第一篇",
    articleType: "news",
    url: null,
    kind: "draft",
    status: "草稿箱",
    publishedAt: new Date(1796000000 * 1000).toISOString(),
  });
  assert.equal(page.records[1].title, "（无标题）");
  // 25 条里只回了 3 条 ⇒ 下一页偏移 3
  assert.equal(page.cursor, "3");
  assert.equal(page.hasMore, true);

  const batch = calls.find((call) => call.pathname === "/cgi-bin/draft/batchget");
  assert.deepEqual(batch.body, { offset: 0, count: 20, no_content: 1 });
});

test("an unverified account refuses direct publishing instead of silently saving a draft", async (context) => {
  const { service } = await createFixture(context, {}, async (input) => {
    throw new Error(`Unexpected call: ${input}`);
  });

  await service.saveConfig(42, {
    appId: "wx8fb8580b51eada51",
    appSecret: "abcdef0123456789abcdef0123456789",
    accountNickname: "因可-DinQor",
    accountType: "personal",
  }, "https://platform.test");

  await assert.rejects(
    () => service.publish({
      userId: 42,
      postId: 142,
      title: "未认证账号",
      summary: "",
      content: "# 正文",
      category: null,
      coverImage: null,
      tags: [],
      delivery: "published",
    }),
    (error) => error.status === 409 && /未认证/.test(error.message),
  );
});

test("published listing keeps the real public URL and maps the article id", async (context) => {
  const calls = [];
  const { service } = await createFixture(context, {}, async (input, init = {}) => {
    const url = new URL(input);
    calls.push({ pathname: url.pathname, body: init.body ? JSON.parse(init.body) : null });
    if (url.pathname === "/cgi-bin/stable_token") {
      return Response.json({ access_token: "wx-token-1", expires_in: 7200 });
    }
    if (url.pathname === "/cgi-bin/freepublish/batchget") {
      return Response.json({
        total_count: 2,
        item_count: 2,
        item: [
          {
            article_id: "1000000123",
            update_time: 1796000000,
            content: { news_item: [{ title: "已发布的一篇", url: "https://mp.weixin.qq.com/s/abc" }] },
          },
          // 没有 article_id 的条目拿不到可操作身份。
          { article_id: "", content: { news_item: [{ title: "no id" }] } },
        ],
      });
    }
    throw new Error(`Unexpected call: ${url.href}`);
  });

  await service.saveConfig(42, {
    appId: "wx8fb8580b51eada51",
    appSecret: "abcdef0123456789abcdef0123456789",
    accountNickname: "因可-DinQor",
    accountType: "verified",
    publishAction: "freepublish",
  }, "https://platform.test");

  const page = await service.listPublished(42, "0", 20);
  assert.equal(page.records.length, 1);
  assert.deepEqual(page.records[0], {
    externalId: "1000000123",
    title: "已发布的一篇",
    articleType: "news",
    url: "https://mp.weixin.qq.com/s/abc",
    kind: "published",
    status: "已发布",
    publishedAt: new Date(1796000000 * 1000).toISOString(),
  });
  assert.equal(page.hasMore, false);
  const batch = calls.find((call) => call.pathname === "/cgi-bin/freepublish/batchget");
  assert.deepEqual(batch.body, { offset: 0, count: 20, no_content: 1 });
});

import { handleInternalPublicationRequest } from "../.test-build/controllers/platform-internal-publication-controller.js";

test("newspic reads owned originals, keeps order, deduplicates receipts and never calls freepublish", async context => {
  const drafts = [], reads = [];
  let uncertain = false, mismatch = false;
  const {db,env,service} = await createFixture(context, {
    INTERNAL_SERVICE_TOKEN:"internal", CONTENT_AUTOMATION_SERVICE_TOKEN:"media", CONTENT_AUTOMATION_SERVICE_URL:"https://content.test",
    CONTENT_AUTOMATION_SERVICE: {async fetch(request) {
      const {userId,id} = await request.json();
      assert.equal(userId,42);
      reads.push(id);
      if (id === 99) return new Response(null,{status:404});
      return new Response(String(id), {headers:{"content-type":"image/png"}});
    }},
  },async (input,init)=>{
    const path = new URL(input).pathname;
    if (path === "/cgi-bin/stable_token") return Response.json({access_token:"token"});
    if (path === "/cgi-bin/material/add_material") return Response.json({media_id:`pic-${await init.body.get("media").text()}`});
    if (path === "/cgi-bin/draft/get") {
      assert.equal(JSON.parse(init.body).media_id,"draft-id");
      const item=structuredClone(drafts.at(-1));
      if (mismatch) item.image_info.image_list.reverse();
      return Response.json({news_item:[item]});
    }
    assert.equal(path,"/cgi-bin/draft/add");
    drafts.push(JSON.parse(init.body).articles[0]);
    return Response.json(uncertain ? {} : {media_id:"draft-id"});
  });
  db.exec(await readFile(new URL("../migrations/0015_wechat_picture_drafts.sql",import.meta.url),"utf8"));
  const appId="wx8fb8580b51eada51";
  await service.saveConfig(42,{appId,appSecret:"abcdef0123456789abcdef0123456789",accountNickname:"故事",accountType:"verified",publishAction:"freepublish"},"https://platform.test");
  const body={userId:42,appId,previewId:crypto.randomUUID(),title:"第三集",caption:"回家\n#故事",assetIds:[8,2]};
  const send=(args,action="draft",token="internal")=>handleInternalPublicationRequest(new Request(`https://platform.test/internal/platform-integration/v1/wechat-pictures/${action}`,{
    method:"POST", headers:{"x-dinqor-service-token":token},body:JSON.stringify(args),
  }),env,{wechat:service});
  assert.equal((await send(body,"target","wrong")).status,401);
  assert.deepEqual(await (await send({userId:42},"target")).json(),{appId,nickname:"故事"});
  assert.equal((await send({...body,appId:"different"})).status,409);
  assert.equal((await send({...body,assetIds:[99]})).status,422);
  for(let i=0;i<2;i++) assert.deepEqual(await (await send(body)).json(),{externalId:"draft-id",articleType:"newspic",delivery:"draft"});
  assert.deepEqual(reads,[99,8,2]);
  assert.deepEqual(drafts,[{article_type:"newspic",title:body.title,content:body.caption,image_info:{image_list:[{image_media_id:"pic-8"},{image_media_id:"pic-2"}]},need_open_comment:0,only_fans_can_comment:0}]);
  mismatch=true;
  assert.equal((await send(body)).status,409);
  assert.equal(drafts.length,1);
  mismatch=false;
  uncertain=true;
  body.previewId=crypto.randomUUID();
  assert.equal((await send(body)).status,502);
  assert.equal((await send(body)).status,409);
  assert.equal(drafts.length,2);
});
