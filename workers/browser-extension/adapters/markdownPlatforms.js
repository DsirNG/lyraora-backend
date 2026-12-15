import {
  downloadImageBlob,
  extFromMime,
  fetchWithTimeout,
  getCookieValue,
  imageFilenameFromUrl,
  readJson,
  rehostMarkdownImages,
  shortText,
  signQcloudCos,
  withHeaderRules,
} from "./runtime.js";

// ─── 7. 博客园 (Cnblogs) ─────────────────────────────────────────
const CNBLOGS_RULES = [
  { urlFilter: "*://i.cnblogs.com/*", headers: { Origin: "https://i.cnblogs.com", Referer: "https://i.cnblogs.com/" } },
  { urlFilter: "*://upload.cnblogs.com/*", headers: { Origin: "https://i.cnblogs.com", Referer: "https://i.cnblogs.com/" } },
  { urlFilter: "*://home.cnblogs.com/*", headers: { Referer: "https://home.cnblogs.com/" } },
];

async function getCnblogsXsrf() {
  await fetchWithTimeout("https://i.cnblogs.com/posts/edit").catch(() => {});
  for (const domain of ["i.cnblogs.com", "cnblogs.com"]) {
    const raw = await getCookieValue(domain, "XSRF-TOKEN");
    if (raw) return decodeURIComponent(raw);
  }
  return null;
}

async function uploadCnblogsImage(xsrf, imgUrl) {
  const blob = await downloadImageBlob(imgUrl);
  const fd = new FormData();
  fd.append("imageFile", blob, imageFilenameFromUrl(imgUrl, blob.type));
  fd.append("host", "www.cnblogs.com");
  fd.append("uploadType", "Paste");
  const res = await fetchWithTimeout("https://upload.cnblogs.com/imageuploader/CorsUpload", {
    method: "POST",
    headers: { accept: "application/json, text/plain, */*", "x-xsrf-token": xsrf },
    body: fd,
  });
  const json = await readJson(res, "上传博客园图片失败");
  const url = json?.message || json?.data || json?.url || json?.imageUrl;
  if (json?.success === false || typeof url !== "string" || !/^https?:\/\//i.test(url)) {
    throw new Error("博客园图片上传未返回有效地址");
  }
  return { url };
}

function buildCnblogsPayload(article, markdown, publishMeta = null) {
  return {
    id: publishMeta?.id ?? null,
    postType: 2,
    accessPermission: 0,
    title: article.title || "未命名文章",
    url: publishMeta?.url ?? null,
    postBody: markdown,
    categoryIds: [],
    categories: null,
    collectionIds: [],
    inSiteCandidate: false,
    inSiteHome: false,
    siteCategoryId: null,
    blogTeamIds: null,
    isPublished: Boolean(publishMeta),
    displayOnHomePage: false,
    isAllowComments: true,
    includeInMainSyndication: false,
    isPinned: false,
    showBodyWhenPinned: false,
    isOnlyForRegisterUser: false,
    isUpdateDateAdded: Boolean(publishMeta),
    entryName: null,
    description: article.summary || null,
    featuredImage: null,
    tags: Array.isArray(article.tags) ? article.tags : [],
    password: null,
    publishAt: null,
    datePublished: new Date().toISOString(),
    dateUpdated: publishMeta ? new Date().toISOString() : null,
    isMarkdown: true,
    isDraft: true,
    ...(publishMeta ? { isAigc: false } : {}),
    autoDesc: publishMeta ? (article.summary || markdown.slice(0, 160)) : null,
    changePostType: false,
    blogId: publishMeta?.blogId ?? 0,
    author: publishMeta?.author ?? null,
    removeScript: false,
    clientInfo: null,
    changeCreatedTime: false,
    canChangeCreatedTime: false,
    isContributeToImpressiveBugActivity: false,
    usingEditorId: 5,
    sourceUrl: null,
  };
}

export async function syncCnblogs(article, { mode = "draft", onProgress } = {}) {
  return withHeaderRules(CNBLOGS_RULES, async () => {
    onProgress?.({ stage: "checking_auth", message: "正在验证博客园登录状态…" });
    const infoRes = await fetchWithTimeout("https://home.cnblogs.com/user/CurrentUserInfo", {
      headers: { "X-Requested-With": "XMLHttpRequest" },
    });
    if (!infoRes.ok) throw new Error("LOCAL_SESSION_MISSING");
    const infoHtml = await infoRes.text();
    const username = infoHtml.match(/href="\/u\/([^/]+)\/"/)?.[1];
    if (!username) throw new Error("LOCAL_SESSION_MISSING");

    const xsrf = await getCnblogsXsrf();
    if (!xsrf) throw new Error("未能读取博客园 XSRF-TOKEN，请刷新博客园页面后重试");

    onProgress?.({ stage: "uploading_images", message: "正在转存博客园正文图片…" });
    const md = await rehostMarkdownImages(article.markdown || article.html || "", (u) => uploadCnblogsImage(xsrf, u), {
      skipPatterns: ["cnblogs.com"],
      onImageProgress: (cur, tot) =>
        onProgress?.({ stage: "uploading_images", current: cur, total: tot, message: `上传博客园图片 ${cur}/${tot}` }),
    });

    onProgress?.({ stage: "saving_draft", message: "正在创建博客园草稿…" });
    const draft = await readJson(
      await fetchWithTimeout("https://i.cnblogs.com/api/posts", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-xsrf-token": xsrf },
        body: JSON.stringify(buildCnblogsPayload(article, md)),
      }),
      "创建博客园草稿失败",
    );
    if (!draft?.id) throw new Error(draft?.error || draft?.message || "创建博客园草稿缺少 ID");
    const postId = String(draft.id);
    const draftUrl = `https://i.cnblogs.com/articles/edit;postId=${postId}`;
    if (mode !== "publish") {
      return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: postId, url: draftUrl };
    }

    onProgress?.({ stage: "publishing", message: "正在正式发布博客园随笔/文章…" });
    const publicUrl = `https://www.cnblogs.com/${encodeURIComponent(username)}/articles/${postId}`;
    const pub = await readJson(
      await fetchWithTimeout("https://i.cnblogs.com/api/posts", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-xsrf-token": xsrf },
        body: JSON.stringify(
          buildCnblogsPayload(article, md, {
            id: Number(postId),
            url: publicUrl,
            blogId: draft.blogId,
            author: draft.author || draft.displayName,
          }),
        ),
      }),
      "发布博客园文章失败",
    );
    return {
      ok: true,
      deliveryMode: "api_publish",
      draftOnly: false,
      draftId: postId,
      url: pub?.url || publicUrl,
    };
  });
}

// ─── 8. 51CTO ────────────────────────────────────────────────────
const CTO_PUBLISH_URL = "https://blog.51cto.com/blogger/publish";
const CTO_DRAFT_URL = "https://blog.51cto.com/blogger/draft";
const CTO_RULES = [
  { urlFilter: "*://blog.51cto.com/*", headers: { Origin: "https://blog.51cto.com", Referer: CTO_PUBLISH_URL } },
];

async function ctoPostForm(url, fields) {
  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers: {
      Accept: "application/json, text/javascript, */*; q=0.01",
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "X-Requested-With": "XMLHttpRequest",
    },
    body: new URLSearchParams(fields).toString(),
  });
  return readJson(res, "51CTO 请求失败");
}

async function upload51CtoImage(imgUrl) {
  const blob = await downloadImageBlob(imgUrl);
  const mime = blob.type || "image/jpeg";
  const filename = `${Date.now()}.${extFromMime(mime)}`;
  const signRes = await ctoPostForm("https://blog.51cto.com/getUploadSign", { upload_type: "image" });
  const sign = signRes?.data?.sign;
  if (signRes?.code !== 0 || !sign) throw new Error(signRes?.msg || "获取 51CTO 上传签名失败");

  const cfgRes = await ctoPostForm("https://blog.51cto.com/getUploadConfig", {
    upload_type: "image",
    upload_sign: sign,
    ext: mime,
    name: filename,
  });
  const uploadUrl = cfgRes?.data?.url;
  const f = cfgRes?.data?.fields;
  if (cfgRes?.code !== 0 || !uploadUrl || !f?.key || !f?.policy) {
    throw new Error(cfgRes?.msg || "获取 51CTO 上传配置失败");
  }
  const fd = new FormData();
  fd.append("key", f.key);
  fd.append("policy", f.policy);
  fd.append("x-amz-algorithm", f["x-amz-algorithm"]);
  fd.append("x-amz-signature", f["x-amz-signature"]);
  fd.append("x-amz-credential", f["x-amz-credential"]);
  fd.append("X-Amz-Date", f["X-Amz-Date"]);
  fd.append("Content-Type", mime);
  fd.append("file", blob, filename);
  const up = await fetchWithTimeout(uploadUrl, { method: "POST", credentials: "omit", body: fd });
  if (!up.ok) throw new Error(`51CTO 存储上传失败: HTTP ${up.status}`);
  return { url: `https://s2.51cto.com/${String(f.key).replace(/^\/+/, "")}` };
}

export async function sync51Cto(article, { mode = "draft", onProgress } = {}) {
  return withHeaderRules(CTO_RULES, async () => {
    onProgress?.({ stage: "checking_auth", message: "正在验证 51CTO 登录状态…" });
    const pageRes = await fetchWithTimeout(CTO_PUBLISH_URL);
    if (!pageRes.ok) throw new Error("LOCAL_SESSION_MISSING");
    const html = await pageRes.text();
    const csrfToken = html.match(/<meta[^>]*\bname=["']csrf-token["'][^>]*\bcontent=["']([^"']+)["']/i)?.[1]
      || html.match(/<meta[^>]*\bcontent=["']([^"']+)["'][^>]*\bname=["']csrf-token["']/i)?.[1];
    if (!csrfToken || !/class=["'][^"']*\buser\b/i.test(html)) {
      throw new Error("LOCAL_SESSION_MISSING");
    }

    onProgress?.({ stage: "uploading_images", message: "正在转存 51CTO 正文图片…" });
    const isMd = Boolean(article.markdown);
    const content = await rehostMarkdownImages(article.markdown || article.html || "", upload51CtoImage, {
      skipPatterns: ["51cto.com"],
      onImageProgress: (cur, tot) =>
        onProgress?.({ stage: "uploading_images", current: cur, total: tot, message: `上传 51CTO 图片 ${cur}/${tot}` }),
    });

    onProgress?.({ stage: "saving_draft", message: "正在保存 51CTO 草稿…" });
    const baseFields = {
      title: article.title || "未命名文章",
      content,
      pid: "",
      cate_id: "",
      custom_id: "0",
      tag: Array.isArray(article.tags) && article.tags.length ? article.tags.slice(0, 5).join(",") : "技术分享",
      abstract: (article.summary || "").slice(0, 200),
      banner_type: "0",
      blog_type: "1",
      copy_code: "1",
      is_hide: "0",
      top_time: "0",
      is_comment: "0",
      is_old: isMd ? "0" : "2",
      blog_id: "",
      did: "",
      work_id: "",
      class_id: "",
      subjectId: "",
      import_type: "-1",
      invite_code: "",
      raffle: "",
      orig: "",
      _csrf: csrfToken,
    };
    const draftRes = await ctoPostForm(CTO_DRAFT_URL, baseFields);
    const did = draftRes?.data?.did;
    if (draftRes?.status !== 1 || !did) {
      throw new Error(draftRes?.msg || "保存 51CTO 草稿失败");
    }
    const draftUrl = `${CTO_DRAFT_URL}/${encodeURIComponent(did)}`;
    if (mode !== "publish") {
      return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: String(did), url: draftUrl };
    }

    onProgress?.({ stage: "publishing", message: "正在选择分类并发布 51CTO 文章…" });
    const catRes = await readJson(
      await fetchWithTimeout("https://blog.51cto.com/category/get-child", {
        headers: { Accept: "application/json", "X-Requested-With": "XMLHttpRequest" },
      }),
      "获取 51CTO 分类失败",
    );
    const firstParent = Array.isArray(catRes?.data) ? catRes.data[0] : null;
    const firstChild = firstParent?.item?.[0];
    const pubRes = await ctoPostForm(CTO_PUBLISH_URL, {
      ...baseFields,
      pid: String(firstParent?.id || ""),
      cate_id: String(firstChild?.id || ""),
      did: String(did),
      top_time: "",
      import_type: "",
      check: "1",
    });
    const blogId = pubRes?.data?.blog_id;
    if (pubRes?.status === 1 && blogId) {
      return { ok: true, deliveryMode: "api_publish", draftOnly: false, draftId: String(did), url: `https://blog.51cto.com/article/${blogId}` };
    }
    return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: String(did), url: draftUrl };
  });
}

// ─── 9. 思否 (SegmentFault) ──────────────────────────────────────
const SF_RULES = [
  { urlFilter: "*://segmentfault.com/gateway/*", headers: { Origin: "https://segmentfault.com", Referer: "https://segmentfault.com/" } },
];

async function getSegmentFaultWriteToken() {
  const res = await fetchWithTimeout("https://segmentfault.com/write");
  if (!res.ok) throw new Error("LOCAL_SESSION_MISSING");
  const html = await res.text();
  const direct = html.match(/serverData"?\s*:\s*\{\s*"Token"\s*:\s*"([^"]+)"/i)?.[1];
  if (direct) return direct;
  const marker = "window.g_initialProps = ";
  const start = html.indexOf(marker);
  if (start >= 0) {
    const end = html.indexOf("</script>", start);
    if (end > start) {
      const jsonStr = html.slice(start + marker.length, end).trim().replace(/;\s*$/, "");
      const key = JSON.parse(jsonStr)?.global?.sessionInfo?.key;
      if (key) return key;
    }
  }
  throw new Error("LOCAL_SESSION_MISSING");
}

async function uploadSegmentFaultImage(token, imgUrl) {
  const blob = await downloadImageBlob(imgUrl);
  const fd = new FormData();
  fd.append("image", blob, imageFilenameFromUrl(imgUrl, blob.type));
  const res = await fetchWithTimeout("https://segmentfault.com/gateway/image", {
    method: "POST",
    headers: { token },
    body: fd,
  });
  const body = await readJson(res, "上传思否图片失败");
  let rawUrl = null;
  if (Array.isArray(body)) {
    if (body[0] !== 1) rawUrl = body[1] || (body[2] ? `https://image-static.segmentfault.com/${body[2]}` : null);
  } else {
    rawUrl = body?.result || body?.url;
  }
  if (!rawUrl) throw new Error("思否图片上传未返回地址");
  return { url: new URL(rawUrl, "https://segmentfault.com").href };
}

export async function syncSegmentFault(article, { mode = "draft", onProgress } = {}) {
  return withHeaderRules(SF_RULES, async () => {
    onProgress?.({ stage: "checking_auth", message: "正在验证思否登录状态与写作凭证…" });
    const token = await getSegmentFaultWriteToken();

    onProgress?.({ stage: "uploading_images", message: "正在转存思否正文图片…" });
    const md = await rehostMarkdownImages(article.markdown || article.html || "", (u) => uploadSegmentFaultImage(token, u), {
      skipPatterns: ["image-static.segmentfault.com", "avatar-static.segmentfault.com"],
      onImageProgress: (cur, tot) =>
        onProgress?.({ stage: "uploading_images", current: cur, total: tot, message: `上传思否图片 ${cur}/${tot}` }),
    });

    const fallbackTagId = 1040000041386368; // "知识"
    onProgress?.({ stage: "saving_draft", message: "正在保存思否草稿…" });
    const draftRes = await fetchWithTimeout("https://segmentfault.com/gateway/draft", {
      method: "POST",
      headers: { "Content-Type": "application/json", accept: "*/*", token },
      body: JSON.stringify({
        title: article.title || "未命名文章",
        tags: mode === "publish" ? [fallbackTagId] : [],
        text: md,
        object_id: "",
        type: "article",
      }),
    });
    const draftBody = await readJson(draftRes, "保存思否草稿失败");
    const record = Array.isArray(draftBody) ? (draftBody[0] === 0 ? draftBody[1] : null) : draftBody;
    const draftId = record?.id;
    if (!draftId) throw new Error("保存思否草稿未返回 ID");
    const draftUrl = `https://segmentfault.com/write?draftId=${encodeURIComponent(draftId)}`;
    if (mode !== "publish") {
      return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: String(draftId), url: draftUrl };
    }

    onProgress?.({ stage: "publishing", message: "正在发布思否文章…" });
    const pubRes = await fetchWithTimeout("https://segmentfault.com/gateway/article", {
      method: "POST",
      headers: { "Content-Type": "application/json", accept: "application/json", token },
      body: JSON.stringify({
        tags: [fallbackTagId],
        title: article.title || "未命名文章",
        text: md,
        draft_id: String(draftId),
        blog_id: "0",
        type: 1,
        url: "",
        cover: "",
        license: null,
        log: "",
      }),
    });
    if (pubRes.ok) {
      const pubBody = await readJson(pubRes, "发布思否文章失败");
      const aid = (pubBody?.data || pubBody)?.id;
      if (aid) {
        return { ok: true, deliveryMode: "api_publish", draftOnly: false, draftId: String(draftId), url: `https://segmentfault.com/a/${aid}` };
      }
    }
    return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: String(draftId), url: draftUrl };
  });
}

// ─── 10. 开源中国 (OSChina) ──────────────────────────────────────
const OSC_API = "https://apiv1.oschina.net/oschinapi";
const OSC_RULES = [
  { urlFilter: "*://apiv1.oschina.net/oschinapi/*", headers: { Origin: "https://my.oschina.net", Referer: "https://my.oschina.net/" } },
];

async function uploadOschinaImage(imgUrl) {
  const blob = await downloadImageBlob(imgUrl);
  const fd = new FormData();
  fd.append("file", blob, imageFilenameFromUrl(imgUrl, blob.type));
  const res = await fetchWithTimeout(`${OSC_API}/ai/creation/project/uploadDetail`, {
    method: "POST",
    body: fd,
  });
  const json = await readJson(res, "上传开源中国图片失败");
  if (!json?.success || !json?.result) throw new Error(json?.message || "开源中国图片上传失败");
  return { url: json.result };
}

export async function syncOschina(article, { mode = "draft", onProgress } = {}) {
  return withHeaderRules(OSC_RULES, async () => {
    onProgress?.({ stage: "checking_auth", message: "正在验证开源中国登录状态…" });
    const me = await readJson(await fetchWithTimeout(`${OSC_API}/user/myDetails`), "检查开源中国登录失败");
    const userId = Number(me?.result?.userId);
    if (!me?.success || !Number.isSafeInteger(userId) || userId <= 0) {
      throw new Error("LOCAL_SESSION_MISSING");
    }

    onProgress?.({ stage: "uploading_images", message: "正在转存开源中国正文图片…" });
    const hasMd = Boolean(article.markdown && article.markdown.trim());
    const content = await rehostMarkdownImages(
      hasMd ? article.markdown : article.html || "",
      uploadOschinaImage,
      {
        skipPatterns: ["oschina.net", "oscimg.net"],
        onImageProgress: (cur, tot) =>
          onProgress?.({ stage: "uploading_images", current: cur, total: tot, message: `上传开源中国图片 ${cur}/${tot}` }),
      },
    );

    onProgress?.({ stage: "saving_draft", message: "正在保存开源中国草稿…" });
    const draftPayload = {
      title: article.title || "未命名文章",
      user: userId,
      content,
      contentType: hasMd ? 1 : 2,
      catalog: 0,
      originUrl: "",
      privacy: true,
      disableComment: false,
    };
    const draft = await readJson(
      await fetchWithTimeout(`${OSC_API}/api/draft/save_draft`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draftPayload),
      }),
      "保存开源中国草稿失败",
    );
    const draftId = draft?.result?.id;
    if (!draft?.success || !draftId) throw new Error(draft?.message || "开源中国草稿保存未返回 ID");
    const draftUrl = `https://my.oschina.net/u/${userId}/blog/ai-write/draft/${draftId}`;
    if (mode !== "publish") {
      return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: String(draftId), url: draftUrl };
    }

    onProgress?.({ stage: "publishing", message: "正在正式发布开源中国博客…" });
    const pub = await readJson(
      await fetchWithTimeout(`${OSC_API}/blog/web/add`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          ...draftPayload,
          type: "1",
          draft: Number(draftId),
          isAiRelated: false,
        }),
      }),
      "发布开源中国文章失败",
    );
    if (pub?.success && pub?.result) {
      return {
        ok: true,
        deliveryMode: "api_publish",
        draftOnly: false,
        draftId: String(draftId),
        url: `https://my.oschina.net/u/${userId}/blog/${pub.result}`,
      };
    }
    return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: String(draftId), url: draftUrl };
  });
}

// ─── 11. 腾讯云开发者社区 (Tencent Cloud Developer) ───────────────
const TC_BASE = "https://cloud.tencent.com/developer";
const TC_RULES = [
  { urlFilter: "*://cloud.tencent.com/developer/api/*", headers: { Origin: "https://cloud.tencent.com", Referer: `${TC_BASE}/article/write-new` } },
  { urlFilter: "*://*.myqcloud.com/*", headers: { Origin: "https://cloud.tencent.com", Referer: `${TC_BASE}/article/write-new` } },
];

async function tcPostJson(url, payload) {
  return readJson(
    await fetchWithTimeout(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
    "腾讯云开发者社区请求失败",
  );
}

async function uploadTencentCloudImage(imgUrl) {
  const blob = await downloadImageBlob(imgUrl);
  const ext = extFromMime(blob.type);
  const info = await tcPostJson(`${TC_BASE}/api/common/cos/upload-info`, { scene: "column.article", extension: ext });
  if (!info?.bucket || !info?.region || !info?.objectKey) {
    throw new Error(info?.message || "获取腾讯云 COS 地址失败");
  }
  const secretRes = await tcPostJson(`${TC_BASE}/api/common/cos/tmp-secret`, {
    objectKey: info.objectKey,
    durationSeconds: 5400,
  });
  const cred = secretRes?.credentials;
  if (!cred?.TmpSecretId || !cred?.TmpSecretKey || !cred?.Token) {
    throw new Error("获取腾讯云 COS 临时凭证失败");
  }
  const credentials = {
    secretId: cred.TmpSecretId.trim(),
    secretKey: cred.TmpSecretKey.trim(),
    token: cred.Token.trim(),
    startTime: secretRes.startTime,
    expiredTime: secretRes.expiredTime,
  };
  const host = `${info.bucket.trim()}.cos.${info.region.trim()}.myqcloud.com`;
  const cleanKey = `/${String(info.objectKey).replace(/^\/+/, "")}`;
  const encodedPath = cleanKey.split("/").map((seg, idx) => (idx === 0 ? "" : encodeURIComponent(seg))).join("/");
  const putUrl = `https://${host}${encodedPath}`;
  const auth = await signQcloudCos({ method: "PUT", host, objectKey: info.objectKey, credentials });

  const up = await fetchWithTimeout(putUrl, {
    method: "PUT",
    credentials: "omit",
    headers: {
      Authorization: auth,
      "Content-Type": blob.type || "application/octet-stream",
      "x-cos-security-token": credentials.token,
    },
    body: blob,
  });
  if (!up.ok) throw new Error(`上传腾讯云 COS 失败: HTTP ${up.status}`);
  if (!info.isPrivateBucket) return { url: putUrl };
  const getAuth = await signQcloudCos({ method: "GET", host, objectKey: info.objectKey, credentials });
  return { url: `${putUrl}?${getAuth}&x-cos-security-token=${encodeURIComponent(credentials.token)}` };
}

export async function syncTencentDev(article, { mode = "draft", onProgress } = {}) {
  return withHeaderRules(TC_RULES, async () => {
    onProgress?.({ stage: "checking_auth", message: "正在验证腾讯云开发者社区登录状态…" });
    const sess = await tcPostJson(`${TC_BASE}/api/user/session`, {});
    if (!sess?.isLogined || !sess?.isQCommunityLogined || !sess?.userInfo?.uid) {
      throw new Error("LOCAL_SESSION_MISSING");
    }

    onProgress?.({ stage: "uploading_images", message: "正在转存腾讯云正文图片…" });
    const mdRaw = await rehostMarkdownImages(article.markdown || "", uploadTencentCloudImage, {
      skipPatterns: ["myqcloud.com"],
      onImageProgress: (cur, tot) =>
        onProgress?.({ stage: "uploading_images", current: cur, total: tot, message: `上传腾讯云图片 ${cur}/${tot}` }),
    });
    const cleanMd = mdRaw.trim();
    const wrappedContent = `<!--markdown-->\n${cleanMd}\n<!--/markdown-->`;
    const plain = cleanMd.replace(/```[\s\S]*?```/g, " ").replace(/[#>*`[\]()!]/g, " ").replace(/\s+/g, " ").trim();
    const summary = (article.summary || plain).slice(0, 200);
    const title = (article.title || "未命名文章").slice(0, 80);

    onProgress?.({ stage: "saving_draft", message: "正在创建腾讯云开发者社区草稿…" });
    const draft = await tcPostJson(`${TC_BASE}/api/article/addArticleDraft`, {
      articleId: 0,
      title,
      content: wrappedContent,
      plain,
      summary,
      userSummary: "",
      sourceType: 0,
      classifyIds: [],
      tagIds: [],
      longtailTag: [],
      columnIds: [],
      openComment: 1,
      closeTextLink: 0,
      pic: "",
      sourceDetail: {},
      zoneName: "",
    });
    const draftId = draft?.draftId;
    if ((draft?.code !== undefined && Number(draft.code) !== 0) || !draftId) {
      throw new Error(draft?.message || draft?.msg || "创建腾讯云草稿失败");
    }
    const draftUrl = `${TC_BASE}/article/write-new?draftId=${encodeURIComponent(draftId)}`;
    if (mode !== "publish") {
      return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: String(draftId), url: draftUrl };
    }

    onProgress?.({ stage: "publishing", message: "正在匹配标签并发布腾讯云文章…" });
    let tagId = null;
    for (const kw of ["AIGC", "JavaScript", "Python", "Java", "数据库"]) {
      const tagRes = await tcPostJson(`${TC_BASE}/api/tag/search`, { keyword: kw, limit: 5 }).catch(() => null);
      const list = Array.isArray(tagRes) ? tagRes : tagRes?.list || tagRes?.data || [];
      const found = list.find((item) => Number(item?.tagId) > 0);
      if (found) {
        tagId = Number(found.tagId);
        break;
      }
    }
    if (tagId) {
      const pub = await tcPostJson(`${TC_BASE}/api/article/addArticle`, {
        title,
        content: wrappedContent,
        plain,
        sourceType: 1,
        classifyIds: [],
        tagIds: [tagId],
        longtailTag: [],
        columnIds: [],
        banComment: 0,
        closeArticleTextLink: 0,
        pic: "",
        userSummary: summary,
        summary,
        vlogIds: [],
        draftId: Number(draftId),
      });
      if (Number(pub?.status) === 0 && pub?.articleId) {
        return {
          ok: true,
          deliveryMode: "api_publish",
          draftOnly: false,
          draftId: String(draftId),
          url: `${TC_BASE}/article/${encodeURIComponent(pub.articleId)}`,
        };
      }
    }
    return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: String(draftId), url: draftUrl };
  });
}

// ─── 12. 阿里云开发者社区 (Aliyun Developer) ──────────────────────
const ALIYUN_BASE = "https://developer.aliyun.com";
const ALIYUN_RULES = [
  { urlFilter: "*://developer.aliyun.com/developer/api/*", headers: { Origin: ALIYUN_BASE, Referer: `${ALIYUN_BASE}/article/new` } },
  { urlFilter: "*://ucc-image.oss-cn-beijing.aliyuncs.com/*", headers: { Origin: ALIYUN_BASE, Referer: `${ALIYUN_BASE}/article/new` } },
];

async function aliyunPost(endpoint, csrf, payload) {
  const url = new URL(endpoint);
  url.searchParams.set("p_csrf", csrf);
  return readJson(
    await fetchWithTimeout(url.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        h_csrf: csrf,
        "X-XSRF-TOKEN": csrf,
      },
      body: JSON.stringify(payload),
    }),
    "阿里云开发者社区请求失败",
  );
}

async function uploadAliyunImage(csrf, imgUrl) {
  const blob = await downloadImageBlob(imgUrl);
  const filename = imageFilenameFromUrl(imgUrl, blob.type);
  const meta = await aliyunPost(`${ALIYUN_BASE}/developer/api/image/getImageUploadUrl`, csrf, {
    imageName: filename,
    imageSize: blob.size,
  });
  const uploadUrl = meta?.data?.uploadUrl;
  const imageUrl = meta?.data?.imageUrl;
  if (!meta?.success || !uploadUrl || !imageUrl) {
    throw new Error(meta?.message || "获取阿里云图片上传地址失败");
  }
  const headers = {};
  for (const [k, v] of Object.entries(meta?.data?.header || {})) {
    if (k.toLowerCase() !== "content-length") headers[k] = String(v);
  }
  if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type") && blob.type) {
    headers["Content-Type"] = blob.type;
  }
  const putRes = await fetchWithTimeout(uploadUrl.replace(/^http:\/\//i, "https://"), {
    method: "PUT",
    credentials: "omit",
    headers,
    body: blob,
  });
  if (!putRes.ok) throw new Error(`阿里云图片 OSS 上传失败: HTTP ${putRes.status} ${shortText(await putRes.text())}`);
  return { url: imageUrl };
}

export async function syncAliyunDev(article, { mode = "draft", onProgress } = {}) {
  return withHeaderRules(ALIYUN_RULES, async () => {
    onProgress?.({ stage: "checking_auth", message: "正在验证阿里云开发者社区登录状态…" });
    const csrf = (await getCookieValue("developer.aliyun.com", "c_csrf"))?.trim();
    if (!csrf) throw new Error("LOCAL_SESSION_MISSING");

    const userRes = await readJson(
      await fetchWithTimeout(`${ALIYUN_BASE}/developer/api/my/user/getUser`, {
        headers: { h_csrf: csrf, "X-XSRF-TOKEN": csrf },
      }),
      "验证阿里云账号失败",
    );
    if (userRes?.success === false || !userRes?.data?.uccId) {
      throw new Error("LOCAL_SESSION_MISSING");
    }

    onProgress?.({ stage: "uploading_images", message: "正在转存阿里云正文图片…" });
    const md = await rehostMarkdownImages(article.markdown || article.html || "", (u) => uploadAliyunImage(csrf, u), {
      skipPatterns: ["ucc.alicdn.com", "ucc-image.oss-cn-beijing.aliyuncs.com"],
      onImageProgress: (cur, tot) =>
        onProgress?.({ stage: "uploading_images", current: cur, total: tot, message: `上传阿里云图片 ${cur}/${tot}` }),
    });

    onProgress?.({ stage: "saving_draft", message: "正在保存阿里云开发者社区草稿…" });
    const draft = await aliyunPost(`${ALIYUN_BASE}/developer/api/articleDraft/putDraft`, csrf, {
      title: article.title || "未命名文章",
      content: md,
      contentRender: "",
      format: null,
      aid: null,
      productTags: [],
      freeTierVOS: [],
    });
    const aid = draft?.data?.aid;
    if (!draft?.success || !aid) {
      throw new Error(draft?.message || "保存阿里云开发者社区草稿失败");
    }
    const draftUrl = `${ALIYUN_BASE}/article/new?edit=${encodeURIComponent(aid)}#/`;
    if (mode === "publish") {
      await chrome.tabs.create({ url: draftUrl, active: true }).catch(() => {});
    }
    return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: String(aid), url: draftUrl };
  });
}
