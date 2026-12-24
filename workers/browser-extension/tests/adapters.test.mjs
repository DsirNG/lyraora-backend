import assert from "node:assert/strict";
import test from "node:test";
import { buildToutiaoCover } from "../adapters/htmlPlatforms.js";

test("Toutiao uses the explicit cover, falls back to the first image and surfaces upload errors", async () => {
  const html = '<img src="https://example.org/body.png">';
  const upload = async url => ({ url, attrs: { web_uri: "asset", img_width: "800", img_height: "600" } });
  const cover = "https://example.org/cover.png";
  const result = await buildToutiaoCover({ cover }, html, upload);
  assert.equal(result.coverType, 2);
  assert.equal(result.covers[0].url, cover);
  assert.equal(result.covers[0].uri, "asset");
  assert.equal(result.covers[0].thumb_width, 800);
  assert.equal((await buildToutiaoCover({}, html, upload)).covers[0].url, "https://example.org/body.png");
  assert.deepEqual(await buildToutiaoCover({}, "", upload), { coverType: 3, covers: [] });
  await assert.rejects(buildToutiaoCover({ cover }, html, async () => { throw Error("upload failed"); }), /upload failed/);
});
import {
  crc32Hex,
  rehostHtmlImages,
  rehostMarkdownImages,
  signAwsV4,
  signQcloudCos,
} from "../adapters/runtime.js";
import { LOCAL_PLATFORM_ADAPTERS, runLocalPlatformAdapter } from "../adapters/index.js";

test("registers all 14 local platform adapters", () => {
  const expected = [
    "zhihu", "weibo", "jianshu", "baijiahao", "toutiao", "bilibili",
    "cnblogs", "51cto", "segmentfault", "oschina", "tencent_dev",
    "aliyun_dev", "douyin", "xiaohongshu",
  ];
  assert.deepEqual(Object.keys(LOCAL_PLATFORM_ADAPTERS).sort(), expected.sort());
});

test("rehostHtmlImages and rehostMarkdownImages rehost external images while skipping platform CDNs", async () => {
  const html = '<p><img src="https://pic1.zhimg.com/keep.png" alt="ok"><img src="https://cdn.example.com/a.jpg" alt="ext"></p>';
  const seenHtml = [];
  const nextHtml = await rehostHtmlImages(
    html,
    async (src) => {
      seenHtml.push(src);
      return { url: "https://wx3.sinaimg.cn/large/abc123.jpg", attrs: { "data-pid": "abc123" } };
    },
    { skipPatterns: ["zhimg.com"] },
  );
  assert.deepEqual(seenHtml, ["https://cdn.example.com/a.jpg"]);
  assert.match(nextHtml, /https:\/\/pic1\.zhimg\.com\/keep\.png/);
  assert.match(nextHtml, /src="https:\/\/wx3\.sinaimg\.cn\/large\/abc123\.jpg"/);
  assert.match(nextHtml, /data-pid="abc123"/);

  const md = "Intro\n![keep](https://img2026.cnblogs.com/1.png)\n![ext](https://api-ppt.dsircity.top/2.png)";
  const seenMd = [];
  const nextMd = await rehostMarkdownImages(
    md,
    async (src) => {
      seenMd.push(src);
      return { url: "https://img2026.cnblogs.com/rehosted.png" };
    },
    { skipPatterns: ["cnblogs.com"] },
  );
  assert.deepEqual(seenMd, ["https://api-ppt.dsircity.top/2.png"]);
  assert.match(nextMd, /!\[ext\]\(https:\/\/img2026\.cnblogs\.com\/rehosted\.png\)/);
});

test("crypto helpers produce valid CRC32, QCloud COS signature, and AWS SigV4 headers", async () => {
  const bytes = new TextEncoder().encode("123456789");
  assert.equal(crc32Hex(bytes), "cbf43926");

  const cosSig = await signQcloudCos({
    method: "PUT",
    host: "test-1250000.cos.ap-guangzhou.myqcloud.com",
    objectKey: "article/img.png",
    credentials: { secretId: "AKID", secretKey: "SK", startTime: 1700000000, expiredTime: 1700003600 },
  });
  assert.match(cosSig, /^q-sign-algorithm=sha1&q-ak=AKID&.*&q-signature=[0-9a-f]{40}$/);

  const awsHeaders = await signAwsV4({
    method: "GET",
    url: "https://imagex.bytedanceapi.com/?Action=ApplyImageUpload&Version=2018-08-01",
    accessKeyId: "AK",
    secretAccessKey: "SK",
    securityToken: "TOK",
  });
  assert.match(awsHeaders.authorization, /^AWS4-HMAC-SHA256 Credential=AK\//);
  assert.equal(awsHeaders["x-amz-security-token"], "TOK");
});

test("Zhihu adapter rehosts external images and saves draft end-to-end", async (context) => {
  const origFetch = globalThis.fetch;
  const origChrome = globalThis.chrome;
  context.after(() => {
    globalThis.fetch = origFetch;
    globalThis.chrome = origChrome;
  });

  const calls = [];
  globalThis.chrome = { runtime: { id: "ext-test" }, declarativeNetRequest: { updateDynamicRules: async () => {} } };
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", body: init.body });
    if (url === "https://www.zhihu.com/api/v4/me") {
      return new Response(JSON.stringify({ id: "u1", name: "Author" }), { status: 200 });
    }
    if (url === "https://zhuanlan.zhihu.com/api/articles/drafts") {
      return new Response(JSON.stringify({ id: 987654 }), { status: 200 });
    }
    if (url === "https://zhuanlan.zhihu.com/api/uploaded_images") {
      return new Response(JSON.stringify({ src: "https://pic4.zhimg.com/rehosted.jpg" }), { status: 200 });
    }
    if (url === "https://zhuanlan.zhihu.com/api/articles/987654/draft") {
      return new Response(JSON.stringify({ id: 987654 }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const progressSteps = [];
  const res = await runLocalPlatformAdapter(
    "zhihu",
    {
      title: "Deep Dive",
      html: '<p>Hello</p><img src="https://external.example/demo.jpg" alt="demo">',
    },
    { mode: "draft", onProgress: (p) => progressSteps.push(p.stage) },
  );

  assert.equal(res.ok, true);
  assert.equal(res.url, "https://zhuanlan.zhihu.com/p/987654/edit");
  assert.ok(progressSteps.includes("uploading_images"));
  const patchCall = calls.find((c) => c.method === "PATCH");
  assert.ok(patchCall);
  assert.match(patchCall.body, /https:\/\/pic4\.zhimg\.com\/rehosted\.jpg/);
  assert.match(patchCall.body, /<figure><img/);
});

test("rehostHtmlImages decodes HTML entities in signed image URLs before uploading", async () => {
  const html = '<p><img src="https://oss.example.com/a.webp?Expires=123&amp;Signature=abc" alt="signed" /></p>';
  const seen = [];
  const next = await rehostHtmlImages(html, async (src) => {
    seen.push(src);
    return { url: "https://pic2.zhimg.com/decoded.webp" };
  });
  assert.deepEqual(seen, ["https://oss.example.com/a.webp?Expires=123&Signature=abc"]);
  assert.match(next, /src="https:\/\/pic2\.zhimg\.com\/decoded\.webp"/);
});

test("Zhihu adapter falls back to binary multipart upload for webp/redirected images and unwraps <p><figure>", async (context) => {
  const origFetch = globalThis.fetch;
  const origChrome = globalThis.chrome;
  context.after(() => {
    globalThis.fetch = origFetch;
    globalThis.chrome = origChrome;
  });

  const calls = [];
  let uploadCalls = 0;
  globalThis.chrome = { runtime: { id: "ext-test" }, declarativeNetRequest: { updateDynamicRules: async () => {} } };
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", body: init.body });
    if (url === "https://www.zhihu.com/api/v4/me") {
      return new Response(JSON.stringify({ id: "u1", name: "Author" }), { status: 200 });
    }
    if (url === "https://zhuanlan.zhihu.com/api/articles/drafts") {
      return new Response(JSON.stringify({ id: 112233 }), { status: 200 });
    }
    if (url === "https://zhuanlan.zhihu.com/api/uploaded_images") {
      uploadCalls += 1;
      if (uploadCalls === 1) {
        // Simulate remote URL fetch failure by Zhihu server
        return new Response(JSON.stringify({ error: { message: "fetch failed" } }), { status: 400 });
      }
      assert.ok(init.body instanceof FormData, "fallback must upload multipart FormData");
      const picture = init.body.get("picture");
      assert.ok(picture instanceof Blob);
      assert.equal(picture.type, "image/webp");
      return new Response(JSON.stringify({ src: "https://pic4.zhimg.com/binary-upload.webp" }), { status: 200 });
    }
    if (url === "https://api.xiaodongding.dpdns.org/api/public/blog/media/diagram.webp?v=1&sig=ok") {
      return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
        status: 200,
        headers: { "content-type": "image/webp" },
      });
    }
    if (url === "https://zhuanlan.zhihu.com/api/articles/112233/draft") {
      return new Response(JSON.stringify({ id: 112233 }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const res = await runLocalPlatformAdapter(
    "zhihu",
    {
      title: "Fallback Test",
      html: '<p>Intro</p>\n<p><img src="https://api.xiaodongding.dpdns.org/api/public/blog/media/diagram.webp?v=1&amp;sig=ok" alt="diagram" /></p>\n<p>End</p>',
    },
    { mode: "draft" },
  );

  assert.equal(res.ok, true);
  assert.equal(uploadCalls, 2);
  const patchCall = calls.find((c) => c.method === "PATCH");
  assert.ok(patchCall);
  const payload = JSON.parse(patchCall.body);
  assert.match(payload.content, /https:\/\/pic4\.zhimg\.com\/binary-upload\.webp/);
  assert.match(payload.content, /<figure><img/);
  assert.doesNotMatch(payload.content, /<p[^>]*>\s*<figure>/i);
});

test("Douyin imageText sync runs in background tab, verifies image upload, and closes tab on draft save", async (context) => {
  const origFetch = globalThis.fetch;
  const origChrome = globalThis.chrome;
  context.after(() => {
    globalThis.fetch = origFetch;
    globalThis.chrome = origChrome;
  });

  let createdOptions = null;
  let removedTabId = null;
  let updatedTab = null;
  let scriptStep = 0;

  globalThis.fetch = async (url) => {
    if (url === "https://cdn.example.com/slide1.png") {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  globalThis.chrome = {
    cookies: {
      getAll: async () => [{ value: "douyin-session-ok" }],
    },
    tabs: {
      create: async (opts) => {
        createdOptions = opts;
        return { id: 77, url: opts.url, status: "complete" };
      },
      get: async (id) => ({ id, status: "complete", url: "https://creator.douyin.com/creator-micro/content/upload?default-tab=3" }),
      update: async (id, opts) => {
        updatedTab = { id, opts };
      },
      remove: async (id) => {
        removedTabId = id;
      },
    },
    scripting: {
      executeScript: async ({ args = [] }) => {
        scriptStep += 1;
        // 1: uploadInputReady check
        if (scriptStep === 1) return [{ result: { ready: true } }];
        // 2: push file into __dinqorPendingFiles
        if (scriptStep === 2) return [{ result: undefined }];
        // 3: baseline snapshot
        if (scriptStep === 3) return [{ result: { previewCount: 0, hadEmptyPrompt: true } }];
        // 4: inject files into input
        if (scriptStep === 4) return [{ result: { ok: true, count: 1 } }];
        // 5: checkUploadAccepted -> accepted!
        if (scriptStep === 5) return [{ result: { accepted: true, previewCount: 1, emptyPromptVisible: false } }];
        // 6: clear __dinqorPendingFiles
        if (scriptStep === 6) return [{ result: undefined }];
        // 7: fill title & desc
        if (scriptStep === 7) {
          return [{ result: { filled: true, url: "https://creator.douyin.com/creator-micro/content/upload?default-tab=3" } }];
        }
        // 8: clickDouyinActionButton("暂存离开")
        if (args[0] === "暂存离开") {
          return [{ result: { clicked: true, url: "https://creator.douyin.com/creator-micro/content/manage" } }];
        }
        return [{ result: null }];
      },
    },
  };

  const res = await runLocalPlatformAdapter(
    "douyin",
    {
      title: "Devin出手机App了",
      markdown: "正文内容\n![slide](https://cdn.example.com/slide1.png)",
    },
    { mode: "draft", format: "imageText" },
  );

  assert.equal(createdOptions?.active, false, "Douyin imageText sync must open tab in background without jumping");
  assert.equal(updatedTab, null, "Must not steal focus when draft save succeeds");
  assert.equal(removedTabId, 77, "Background tab should be closed after draft save");
  assert.equal(res.ok, true);
  assert.equal(res.deliveryMode, "editor_draft");
  assert.equal(res.draftOnly, true);
});
