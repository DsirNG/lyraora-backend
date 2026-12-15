import {
  blobToBase64,
  closeTabIfCreated,
  crc32Hex,
  downloadImageBlob,
  ensureCreatorTab,
  fetchWithTimeout,
  getCookieValue,
  readJson,
  rehostMarkdownImages,
  runInTab,
  shortText,
  signAwsV4,
  withHeaderRules,
} from "./runtime.js";

// ─── 13. 抖音长文 (Douyin Long-Article) ───────────────────────────
const DOUYIN_AID = "1128";
const DOUYIN_SERVICE_ID = "jm8ajry58r";
const DOUYIN_RULES = [
  { urlFilter: "*://imagex.bytedanceapi.com/*", headers: { Origin: "https://creator.douyin.com", Referer: "https://creator.douyin.com/" } },
  { urlFilter: "*://tos-*.snssdk.com/*", headers: { Origin: "https://creator.douyin.com", Referer: "https://creator.douyin.com/" } },
  { urlFilter: "*://tos-*.douyin.com/*", headers: { Origin: "https://creator.douyin.com", Referer: "https://creator.douyin.com/" } },
];

function createDouyinCreationId() {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let prefix = "";
  for (let i = 0; i < 8; i += 1) prefix += chars[Math.floor(Math.random() * chars.length)];
  return `${prefix}${Date.now()}`;
}

async function callInDouyinTab(tabId, url, method = "GET", jsonBody = null) {
  const res = await runInTab(
    tabId,
    async (endpoint, httpMethod, bodyStr) => {
      try {
        const init = { method: httpMethod, credentials: "include" };
        if (bodyStr) {
          init.headers = { "Content-Type": "application/json" };
          init.body = bodyStr;
        }
        const r = await fetch(endpoint, init);
        const text = await r.text();
        if (r.headers.get("x-tt-verify-passport-decision") || r.headers.get("bd_passport_security_gateway") === "1") {
          return { ok: false, verificationRequired: true };
        }
        if (!r.ok) return { ok: false, error: `HTTP ${r.status}: ${text.slice(0, 180)}` };
        return { ok: true, data: JSON.parse(text) };
      } catch (e) {
        return { ok: false, error: e?.message || String(e) };
      }
    },
    [url, method, jsonBody ? JSON.stringify(jsonBody) : null],
  );
  if (!res?.ok) {
    if (res?.verificationRequired) throw new Error("抖音触发了账号安全验证，请在抖音创作服务平台完成验证后重试");
    throw new Error(res?.error || "抖音创作者请求失败");
  }
  return res.data;
}

async function uploadDouyinImage(tabId, sts, imgUrl, imageInfoCollector) {
  const blob = await downloadImageBlob(imgUrl);
  const bytes = new Uint8Array(await blob.arrayBuffer());

  const applyUrl = `https://imagex.bytedanceapi.com/?Action=ApplyImageUpload&Version=2018-08-01&ServiceId=${DOUYIN_SERVICE_ID}`;
  const applyHeaders = await signAwsV4({
    method: "GET",
    url: applyUrl,
    accessKeyId: sts.AccessKeyID,
    secretAccessKey: sts.SecretAccessKey,
    securityToken: sts.SessionToken,
    region: "cn-north-1",
    service: "imagex",
  });
  const applyJson = await readJson(
    await fetchWithTimeout(applyUrl, { method: "GET", credentials: "omit", headers: applyHeaders }),
    "申请抖音图片上传地址失败",
  );
  const uploadAddr = applyJson?.Result?.UploadAddress;
  const storeInfo = uploadAddr?.StoreInfos?.[0];
  const uploadHost = uploadAddr?.UploadHosts?.[0];
  if (!uploadAddr?.SessionKey || !storeInfo?.StoreUri || !uploadHost) {
    throw new Error("抖音图片上传地址字段不完整");
  }

  const putRes = await fetchWithTimeout(`https://${uploadHost}/${storeInfo.StoreUri}`, {
    method: "PUT",
    credentials: "omit",
    headers: {
      Authorization: storeInfo.Auth,
      "Content-Type": blob.type || "application/octet-stream",
      "Content-CRC32": crc32Hex(bytes),
    },
    body: blob,
  });
  if (!putRes.ok) {
    throw new Error(`上传抖音图片 TOS 失败: HTTP ${putRes.status} ${shortText(await putRes.text())}`);
  }

  const commitUrl = `https://imagex.bytedanceapi.com/?Action=CommitImageUpload&Version=2018-08-01&ServiceId=${DOUYIN_SERVICE_ID}`;
  const commitBody = JSON.stringify({ SessionKey: uploadAddr.SessionKey });
  const commitHeaders = await signAwsV4({
    method: "POST",
    url: commitUrl,
    accessKeyId: sts.AccessKeyID,
    secretAccessKey: sts.SecretAccessKey,
    securityToken: sts.SessionToken,
    region: "cn-north-1",
    service: "imagex",
    body: commitBody,
  });
  const commitJson = await readJson(
    await fetchWithTimeout(commitUrl, {
      method: "POST",
      credentials: "omit",
      headers: { ...commitHeaders, "Content-Type": "application/json" },
      body: commitBody,
    }),
    "提交抖音图片上传失败",
  );
  const meta = commitJson?.Result?.PluginResult?.[0];
  const previewData = await callInDouyinTab(
    tabId,
    `https://creator.douyin.com/aweme/v1/creator/get/url/?uri=${encodeURIComponent(storeInfo.StoreUri)}&aid=${DOUYIN_AID}`,
    "GET",
  );
  const previewUrl = previewData?.url?.url_list?.[0] || "";
  imageInfoCollector.push({
    key: storeInfo.StoreUri,
    value: {
      url: previewUrl,
      width: meta?.ImageWidth || 0,
      height: meta?.ImageHeight || 0,
    },
  });
  return { url: storeInfo.StoreUri };
}

export async function syncDouyin(article, { mode = "draft", onProgress } = {}) {
  return withHeaderRules(DOUYIN_RULES, async () => {
    onProgress?.({ stage: "checking_auth", message: "正在验证抖音创作服务平台登录状态…" });
    const assistCookie = await getCookieValue("douyin.com", "passport_assist_user");
    const sessionCookie =
      assistCookie ||
      (await getCookieValue("douyin.com", "sessionid")) ||
      (await getCookieValue("douyin.com", "sessionid_ss"));
    if (!sessionCookie) throw new Error("LOCAL_SESSION_MISSING");

    const tabHandle = await ensureCreatorTab("https://creator.douyin.com/*", "https://creator.douyin.com/", {
      reuseFilter: (t) => !String(t.url || "").includes("/creator-micro/content/post/"),
    });

    try {
      let sts = null;
      const imageInfoList = [];
      let md = article.markdown || article.html || "";

      if (/!\[[^\]]*\]\((https?:\/\/|data:image\/)|<img\b/i.test(md)) {
        onProgress?.({ stage: "uploading_images", message: "正在申请抖音图片上传凭证…" });
        const authData = await callInDouyinTab(
          tabHandle.tabId,
          `https://creator.douyin.com/web/api/media/upload/auth/v5/?aid=${DOUYIN_AID}`,
          "GET",
        );
        if (authData?.status_code === 0 && authData?.auth) {
          sts = JSON.parse(authData.auth);
        }
        if (sts?.AccessKeyID) {
          md = await rehostMarkdownImages(md, (u) => uploadDouyinImage(tabHandle.tabId, sts, u, imageInfoList), {
            skipPatterns: ["douyin.com", "snssdk.com", "byteimg.com", "bytedanceapi.com", DOUYIN_SERVICE_ID],
            onImageProgress: (cur, tot) =>
              onProgress?.({ stage: "uploading_images", current: cur, total: tot, message: `上传抖音图片 ${cur}/${tot}` }),
          });
        }
      }

      const creationId = createDouyinCreationId();
      const initTimestamp = Math.floor(Date.now() / 1000);
      const title = (article.title || "未命名文章").slice(0, 30);

      onProgress?.({ stage: "saving_draft", message: "正在写入抖音长文草稿箱…" });
      const draftResp = await callInDouyinTab(
        tabHandle.tabId,
        `https://creator.douyin.com/web/api/media/aweme/draft?aid=${DOUYIN_AID}`,
        "POST",
        {
          item: {
            common: {
              draft: {
                title,
                description: "",
                long_article: md,
                image_info: imageInfoList,
                head_poster: "",
                poster: "",
                text_extra: "[]",
                visibility_type: 0,
                timing: 0,
                creation_id: creationId,
                init_timestamp: initTimestamp,
                req_type: 0,
              },
            },
            cover: {},
          },
        },
      );
      if (draftResp?.status_code !== 0) {
        throw new Error(draftResp?.status_msg || "保存抖音长文草稿失败");
      }
      const draftUrl = `https://creator.douyin.com/creator-micro/content/post/article?enter_from=draft&creation_id=${encodeURIComponent(creationId)}&init_timestamp=${initTimestamp}`;
      if (mode === "publish") {
        await chrome.tabs.create({ url: draftUrl, active: true }).catch(() => {});
      }
      return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: creationId, url: draftUrl };
    } finally {
      await closeTabIfCreated(tabHandle);
    }
  });
}

// ─── 14. 小红书长文笔记 (Xiaohongshu Long-Article IndexedDB) ──────
const XHS_ORIGIN = "https://creator.xiaohongshu.com";
const XHS_ARTICLE_PAGE = `${XHS_ORIGIN}/publish/publish?from=menu&target=article`;
const XHS_RULES = [
  { urlFilter: "*://creator.xiaohongshu.com/*", headers: { Origin: XHS_ORIGIN, Referer: XHS_ARTICLE_PAGE } },
  { urlFilter: "*://ros-upload.xiaohongshu.com/*", headers: { Origin: XHS_ORIGIN, Referer: `${XHS_ORIGIN}/` } },
];

function parseInlineRuns(text = "") {
  const runs = [];
  const parts = String(text)
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, "")
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .split(/(\*\*[^*]+\*\*)/g);
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      runs.push({ type: "text", text: part.slice(2, -2), marks: [{ type: "highlight" }] });
    } else {
      runs.push({ type: "text", text: part });
    }
  }
  return runs;
}

function buildXiaohongshuRichDoc(markdown = "", uploadedImages = new Map()) {
  const lines = String(markdown).replace(/\r\n/g, "\n").split("\n");
  const content = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }
    if (trimmed.startsWith("```")) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const codeText = codeLines.join("\n").trim();
      if (codeText) {
        content.push({ type: "paragraph", content: [{ type: "text", text: codeText }] });
      }
      continue;
    }

    const imgMatch = trimmed.match(/^!\[([^\]]*)\]\((https?:\/\/[^)\s]+|data:image\/[^)\s]+)\)$/);
    if (imgMatch) {
      const origUrl = imgMatch[2];
      const info = uploadedImages.get(origUrl);
      const width = 410;
      const height = info?.width ? Math.round((width * (info.height || 0)) / info.width) : 0;
      content.push({
        type: "image",
        attrs: {
          imgs: [{ src: info?.url || origUrl, desc: "", percent: 30, width, height }],
        },
      });
      i += 1;
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = Math.min(3, headingMatch[1].length);
      const runs = parseInlineRuns(headingMatch[2]);
      if (runs.length) {
        content.push({ type: "heading", attrs: { level }, content: runs });
      }
      i += 1;
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        const itemRuns = parseInlineRuns(lines[i].trim().replace(/^[-*+]\s+/, ""));
        items.push({
          type: "listItem",
          content: [{ type: "paragraph", ...(itemRuns.length ? { content: itemRuns } : {}) }],
        });
        i += 1;
      }
      content.push({ type: "bulletList", content: items });
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        const itemRuns = parseInlineRuns(lines[i].trim().replace(/^\d+\.\s+/, ""));
        items.push({
          type: "listItem",
          content: [{ type: "paragraph", ...(itemRuns.length ? { content: itemRuns } : {}) }],
        });
        i += 1;
      }
      content.push({ type: "orderedList", attrs: { start: 1 }, content: items });
      continue;
    }

    if (trimmed.startsWith(">")) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      const runs = parseInlineRuns(quoteLines.join(" "));
      if (runs.length) {
        content.push({ type: "blockquote", content: [{ type: "paragraph", content: runs }] });
      }
      continue;
    }

    // Inline images inside a paragraph
    for (const m of trimmed.matchAll(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+|data:image\/[^)\s]+)\)/g)) {
      const origUrl = m[2];
      const info = uploadedImages.get(origUrl);
      const width = 410;
      const height = info?.width ? Math.round((width * (info.height || 0)) / info.width) : 0;
      content.push({
        type: "image",
        attrs: { imgs: [{ src: info?.url || origUrl, desc: "", percent: 30, width, height }] },
      });
    }
    const runs = parseInlineRuns(trimmed);
    if (runs.length) {
      content.push({ type: "paragraph", content: runs });
    }
    i += 1;
  }

  if (content.length === 0) content.push({ type: "paragraph" });
  return { type: "doc", content };
}

async function getBlobDimensions(blob) {
  if (typeof createImageBitmap !== "function") return { width: 800, height: 600 };
  try {
    const bmp = await createImageBitmap(blob);
    const dims = { width: bmp.width || 800, height: bmp.height || 600 };
    bmp.close();
    return dims;
  } catch {
    return { width: 800, height: 600 };
  }
}

async function uploadXiaohongshuImage(tabId, imgUrl) {
  const blob = await downloadImageBlob(imgUrl);
  const mime = blob.type || "image/jpeg";
  const dims = await getBlobDimensions(blob);
  const b64 = await blobToBase64(blob);

  const res = await runInTab(
    tabId,
    async (base64Data, contentType) => {
      try {
        if (/^\/login(?:\/|$)/.test(location.pathname)) {
          return { ok: false, error: "LOCAL_SESSION_MISSING" };
        }
        const apiPath = "/api/media/v1/upload/creator/permit?biz_name=spectrum&scene=image&file_count=1&version=1&source=web";
        const headers = { Accept: "application/json, text/plain, */*" };
        if (typeof window._webmsxyw === "function") {
          const sig = window._webmsxyw(apiPath);
          if (sig) {
            for (const key of ["X-s", "X-t", "X-s-common"]) {
              if (sig[key]) headers[key] = sig[key];
            }
          }
        }
        const permitRes = await fetch(`https://creator.xiaohongshu.com${apiPath}`, {
          method: "GET",
          credentials: "include",
          headers,
        });
        const permitJson = await permitRes.json();
        const permits = permitJson?.data?.uploadTempPermits;
        if (!permitJson?.success || !permits?.[0]) {
          return { ok: false, error: "获取小红书图片上传许可失败" };
        }
        const target = permits.find((p) => p.uploadAddr === "ros-upload.xiaohongshu.com") || permits[0];
        const fileId = target?.fileIds?.[0];
        if (!fileId) return { ok: false, error: "小红书未返回 fileId" };

        const bin = atob(base64Data);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        const fileBlob = new Blob([bytes], { type: contentType });

        const putRes = await fetch(`https://${target.uploadAddr}/${fileId}`, {
          method: "PUT",
          headers: {
            Authorization: target.token,
            "Content-Type": contentType,
            "x-cos-security-token": target.token,
          },
          body: fileBlob,
        });
        if (!putRes.ok) return { ok: false, error: `上传小红书图片失败: HTTP ${putRes.status}` };
        return {
          ok: true,
          fileId,
          previewUrl: putRes.headers.get("x-ros-preview-url") || `https://ros-preview.xhscdn.com/${fileId}`,
        };
      } catch (e) {
        return { ok: false, error: e?.message || String(e) };
      }
    },
    [b64, mime],
  );
  if (!res?.ok) throw new Error(res?.error || "小红书图片上传失败");
  return { url: res.previewUrl, fileId: res.fileId, width: dims.width, height: dims.height };
}

export async function syncXiaohongshu(article, { mode = "draft", onProgress } = {}) {
  return withHeaderRules(XHS_RULES, async () => {
    onProgress?.({ stage: "checking_auth", message: "正在验证小红书创作者平台登录状态…" });
    const userJson = await readJson(
      await fetchWithTimeout(`${XHS_ORIGIN}/api/galaxy/user/info`, {
        headers: { Accept: "application/json, text/plain, */*" },
      }),
      "检查小红书登录失败",
    );
    const userId = userJson?.data?.userId ? String(userJson.data.userId) : null;
    if (!userJson?.success || !userId) throw new Error("LOCAL_SESSION_MISSING");

    const md = article.markdown || article.html || "";
    const tabHandle = await ensureCreatorTab("https://creator.xiaohongshu.com/publish/publish*", XHS_ARTICLE_PAGE);

    try {
      const imgUrls = [
        ...new Set(
          [...md.matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+|data:image\/[^)\s]+)\)/g)].map((m) => m[1]),
        ),
      ];
      const uploadedImages = new Map();
      for (let idx = 0; idx < imgUrls.length; idx += 1) {
        onProgress?.({
          stage: "uploading_images",
          current: idx + 1,
          total: imgUrls.length,
          message: `上传小红书图片 ${idx + 1}/${imgUrls.length}`,
        });
        try {
          const uploaded = await uploadXiaohongshuImage(tabHandle.tabId, imgUrls[idx]);
          uploadedImages.set(imgUrls[idx], uploaded);
        } catch {
          // Keep original reference on single image failure
        }
      }

      const title = (article.title || "未命名笔记").slice(0, 64);
      const richJson = buildXiaohongshuRichDoc(md, uploadedImages);
      const draftId = crypto.randomUUID();

      onProgress?.({ stage: "saving_draft", message: "正在写入小红书长文笔记草稿库…" });
      const dbResult = await runInTab(
        tabHandle.tabId,
        async (id, noteTitle, docJson, uid) => {
          const dbName = "draft-database-v1";
          const storeName = "article-draft";
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          const deadline = Date.now() + 10000;

          const checkStore = () =>
            new Promise((resolve) => {
              let settled = false;
              let upgraded = false;
              const req = indexedDB.open(dbName);
              req.onupgradeneeded = () => {
                upgraded = true;
                req.transaction?.abort();
              };
              req.onerror = () => {
                if (!settled) {
                  settled = true;
                  resolve(upgraded ? false : false);
                }
              };
              req.onsuccess = () => {
                const db = req.result;
                const has = db.objectStoreNames.contains(storeName);
                db.close();
                if (!settled) {
                  settled = true;
                  resolve(has);
                }
              };
            });

          let storeReady = false;
          while (Date.now() < deadline && !storeReady) {
            storeReady = await checkStore();
            if (!storeReady) await wait(300);
          }
          if (!storeReady) {
            return { ok: false, error: "小红书长文草稿库尚未初始化，请先打开一次小红书创作服务平台后再同步" };
          }

          return new Promise((resolve) => {
            const req = indexedDB.open(dbName);
            req.onerror = () => resolve({ ok: false, error: "打开小红书 IndexedDB 失败" });
            req.onsuccess = () => {
              try {
                const db = req.result;
                const tx = db.transaction([storeName], "readwrite");
                const store = tx.objectStore(storeName);
                const record = {
                  content: {
                    contextStore: {
                      liveContext: { time: 0, title: "" },
                      previewAuditContext: {
                        status: 0,
                        detail: {
                          hasLimit: true,
                          remainingCalls: 0,
                          taskId: "",
                          taskType: "1",
                          status: 0,
                          taskResultInfo: { detectionStatus: 1, optimizationPoints: [] },
                        },
                        isChange: false,
                      },
                      coverContext: {
                        coverUrl: "",
                        cover: {
                          width: 0,
                          height: 0,
                          fileid: "",
                          frame: { ts: 0, isUserSelect: false, isUpload: false },
                          stickers: { version: 2, neptune: [] },
                          fonts: [],
                          coverTemplateId: "",
                          extra_info_json: "",
                        },
                        templateBlob: null,
                        rate: 0,
                        recommendCoverIdx: -1,
                      },
                      goodsContext: { goodsInfo: {}, goodsPreviewDetail: [] },
                      bizRelationContext: { bizRelation: [] },
                      recommendCovers: [],
                    },
                    draftStore: {
                      descInnerHTML: "",
                      descLength: 0,
                      video: {
                        width: 0,
                        height: 0,
                        fileid: "",
                        fsize: 0,
                        duration: 0,
                        videoId: "",
                        videoMarks: [],
                        timelines: [],
                        frame: { ts: 0, userSelect: false },
                        transcodeVideoFileId: "",
                        coverInfo: {},
                      },
                      videoInfo: null,
                      audioInfo: null,
                      videoMeta: "",
                      audioMeta: "",
                      cover: {
                        width: 0,
                        height: 0,
                        fileid: "",
                        frame: { ts: 0, isUserSelect: false, isUpload: false },
                        stickers: { neptune: [], version: 2 },
                        fonts: [],
                      },
                      chapters: [],
                      markers: [],
                      needTranscode: false,
                      imgList: [],
                      colorGroup: null,
                      title: noteTitle,
                      desc: "",
                      ats: [],
                      hashTag: [],
                    },
                    settingStore: {
                      privacyInfo: { opType: 1, type: 0, userIds: [] },
                      collectionId: "",
                      orderId: "",
                      brandAccountId: "",
                      noteSketch: { id: "", name: "" },
                      original: false,
                      originalDateStamp: "",
                      coProduceBind: { enable: true },
                      noteCopyBind: { copyable: true },
                      coOrderId: "",
                      interactionPermissionBind: { commentPermission: 0 },
                      fileRelate: { fileId: "", docId: "", docName: "", docShowName: "", docType: "", docSize: 0 },
                    },
                    articleStore: {
                      articleContent: JSON.stringify({ metaInfo: { author_text: "" } }),
                      summeryContent: JSON.stringify({ pic_title: noteTitle, pic_summary: "" }),
                      orderPattern: JSON.stringify({ ol_prefix: "{}", subtitle_prefix: "{}" }),
                      richJson: docJson,
                      articleTitle: noteTitle,
                      articleEditorMode: 0,
                      authorAndSummaryTemp: { author: "", summary: "", readingStats: "" },
                      selectedThemeId: 6,
                      selectedColorIndexMap: {},
                      blob2Map: {},
                      coverSetting: { styleType: 0, showAuthor: true, showReadingStats: true, showSummery: true },
                      editPageSource: "import",
                      schemaCopy: {},
                      url2FileIdMap: {},
                    },
                    shortDraftStore: {
                      isShort: true,
                      editStatus: 0,
                      textCardList: [
                        { createTime: Date.now(), text: "", originText: "", length: 0, image: "", imageFileId: "", isManualInsert: false },
                      ],
                      coverList: [],
                      currentCoverIdx: 0,
                      cacheData: {},
                    },
                    publishStore: {
                      publishType: 1,
                      imageNoteOrigin: 0,
                      systemId: "web",
                      step: 0,
                      uploadState: 2,
                      status: 0,
                      codec: "unknown",
                    },
                  },
                  draftId: id,
                  uid,
                  timeStamp: Date.now(),
                };
                const putReq = store.put(record);
                putReq.onsuccess = () => {
                  db.close();
                  resolve({ ok: true });
                };
                putReq.onerror = () => {
                  db.close();
                  resolve({ ok: false, error: putReq.error?.message || "写入小红书草稿失败" });
                };
              } catch (err) {
                resolve({ ok: false, error: err?.message || String(err) });
              }
            };
          });
        },
        [draftId, title, richJson, userId],
      );

      if (!dbResult?.ok) {
        throw new Error(dbResult?.error || "写入小红书长文草稿库失败");
      }
      if (mode === "publish") {
        await chrome.tabs.update(tabHandle.tabId, { active: true }).catch(() => {});
        return { ok: true, deliveryMode: "indexeddb_draft", draftOnly: true, draftId, url: XHS_ARTICLE_PAGE };
      }
      await closeTabIfCreated(tabHandle);
      return { ok: true, deliveryMode: "indexeddb_draft", draftOnly: true, draftId, url: XHS_ARTICLE_PAGE };
    } catch (err) {
      await closeTabIfCreated(tabHandle);
      throw err;
    }
  });
}
