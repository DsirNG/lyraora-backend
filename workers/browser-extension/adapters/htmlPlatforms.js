import {
  blobToDataUri,
  closeTabIfCreated,
  delay,
  downloadImageBlob,
  ensureCreatorTab,
  fetchWithTimeout,
  getCookieValue,
  imageFilenameFromUrl,
  readJson,
  readJsonp,
  rehostHtmlImages,
  runInTab,
  shortText,
  withHeaderRules,
} from "./runtime.js";

function extractFirstImageSrc(html = "") {
  return html.match(/<img\b[^>]*?\bsrc=["'](https?:\/\/[^"']+)["']/i)?.[1] || "";
}

// ─── 1. 知乎 (Zhihu) ──────────────────────────────────────────────
const ZHIHU_RULES = [
  { urlFilter: "*://www.zhihu.com/api/*", headers: { "x-requested-with": "fetch" } },
  { urlFilter: "*://zhuanlan.zhihu.com/api/*", headers: { "x-requested-with": "fetch", Origin: "https://zhuanlan.zhihu.com", Referer: "https://zhuanlan.zhihu.com/write" } },
  { urlFilter: "*://api.zhihu.com/*", headers: { "x-requested-with": "fetch" } },
];

function transformZhihuHtml(html) {
  let out = html || "";
  out = out.replace(/<figure[^>]*>\s*(<table[\s\S]*?<\/table>)\s*<\/figure>/gi, "$1");
  out = out.replace(/<table[^>]*>([\s\S]*?)<\/table>/gi, (_, inner) => {
    const thead = inner.match(/<thead[^>]*>([\s\S]*?)<\/thead>/i)?.[1] || "";
    const headRows = thead ? thead.replace(/<td([^>]*)>/gi, "<th$1>").replace(/<\/td>/gi, "</th>") : "";
    const bodyRows = inner
      .replace(/<thead[^>]*>[\s\S]*?<\/thead>/gi, "")
      .replace(/<\/?tbody[^>]*>/gi, "");
    return `<table data-draft-node="block" data-draft-type="table" data-size="normal" data-row-style="normal"><tbody>${headRows}${bodyRows}</tbody></table>`;
  });
  // Unwrap standalone <p><img ...></p> so wrapping with <figure> never produces invalid <p><figure> nesting.
  out = out.replace(/<p[^>]*>\s*(<figure[^>]*>[\s\S]*?<\/figure>|<img\b[^>]*>)\s*<\/p>/gi, "$1");
  out = out.replace(/(<figure[^>]*>[\s\S]*?<\/figure>)|(<img\b[^>]*>)/gi, (m, fig, img) => (fig ? m : `<figure>${img}</figure>`));
  out = out.replace(/<pre([^>]*)>\s*<code([^>]*)class="[^"]*\blanguage-([\w+-]+)\b[^"]*"([^>]*)>/gi, '<pre lang="$3"><code>');
  out = out.replace(/\s*style="[^"]*"/gi, "");
  return out;
}

async function uploadZhihuImageBinary(imgUrl) {
  const blob = await downloadImageBlob(imgUrl);
  const fd = new FormData();
  fd.append("picture", blob, imageFilenameFromUrl(imgUrl, blob.type));
  fd.append("source", "article");
  const res = await fetchWithTimeout("https://zhuanlan.zhihu.com/api/uploaded_images", {
    method: "POST",
    headers: { "x-requested-with": "fetch" },
    body: fd,
  });
  const data = await readJson(res, "知乎图片本地上传失败");
  if (!data?.src) throw new Error("知乎图片本地上传缺少 src");
  return { url: data.src };
}

async function uploadZhihuImage(imgUrl) {
  if (imgUrl.startsWith("data:")) {
    return uploadZhihuImageBinary(imgUrl);
  }
  try {
    const res = await fetchWithTimeout("https://zhuanlan.zhihu.com/api/uploaded_images", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "x-requested-with": "fetch" },
      body: new URLSearchParams({ url: imgUrl, source: "article" }),
    });
    const data = await readJson(res, "知乎图片远程转存失败");
    if (data?.src) return { url: data.src };
  } catch {
    // Fall back to local binary download + multipart upload (handles 302 redirects, signed OSS URLs, and remote fetch blocks).
  }
  return uploadZhihuImageBinary(imgUrl);
}

export async function syncZhihu(article, { mode = "draft", onProgress } = {}) {
  return withHeaderRules(ZHIHU_RULES, async () => {
    onProgress?.({ stage: "checking_auth", message: "正在验证知乎登录态…" });
    const me = await readJson(
      await fetchWithTimeout("https://www.zhihu.com/api/v4/me", { headers: { "x-requested-with": "fetch" } }),
      "检查知乎登录状态失败",
    );
    if (!me?.id) throw new Error("LOCAL_SESSION_MISSING");

    const title = (article.title || "未命名文章").slice(0, 100);
    onProgress?.({ stage: "creating_draft", message: "正在创建知乎草稿…" });
    const created = await readJson(
      await fetchWithTimeout("https://zhuanlan.zhihu.com/api/articles/drafts", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-requested-with": "fetch" },
        body: JSON.stringify({ title, content: "", delta_time: 0 }),
      }),
      "创建知乎草稿失败",
    );
    if (!created?.id) throw new Error("创建知乎草稿未返回 ID");
    const draftId = String(created.id);

    onProgress?.({ stage: "uploading_images", message: "正在转存知乎正文图片…" });
    let html = await rehostHtmlImages(
      article.html || `<p>${article.markdown || ""}</p>`,
      uploadZhihuImage,
      {
        skipPatterns: ["zhimg.com"],
        onImageProgress: (cur, tot) =>
          onProgress?.({ stage: "uploading_images", current: cur, total: tot, message: `上传知乎图片 ${cur}/${tot}` }),
      },
    );

    html = transformZhihuHtml(html);
    onProgress?.({ stage: "saving_draft", message: "正在写入知乎草稿正文…" });
    const patchRes = await fetchWithTimeout(`https://zhuanlan.zhihu.com/api/articles/${draftId}/draft`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "x-requested-with": "fetch" },
      body: JSON.stringify({ title, content: html }),
    });
    if (!patchRes.ok) {
      throw new Error(`保存知乎草稿失败: HTTP ${patchRes.status} ${shortText(await patchRes.text())}`);
    }
    const draftUrl = `https://zhuanlan.zhihu.com/p/${draftId}/edit`;
    if (mode !== "publish") {
      return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId, url: draftUrl };
    }

    onProgress?.({ stage: "publishing", message: "正在通过知乎编辑环境提交发布…" });
    const tab = await chrome.tabs.create({ url: draftUrl, active: false });
    try {
      await delay(3500);
      const pubRes = await runInTab(tab.id, async (id) => {
        try {
          const r = await fetch(`https://zhuanlan.zhihu.com/api/articles/${id}/publish`, {
            method: "PUT",
            credentials: "include",
            headers: { "content-type": "application/json", "x-requested-with": "fetch" },
            body: JSON.stringify({ column: null, commentPermission: "anyone" }),
          });
          const txt = await r.text();
          return { ok: r.ok, status: r.status, body: txt.slice(0, 300) };
        } catch (e) {
          return { ok: false, error: e?.message || String(e) };
        }
      }, [draftId]);
      if (pubRes?.ok) {
        await chrome.tabs.remove(tab.id).catch(() => {});
        return { ok: true, deliveryMode: "api_publish", draftOnly: false, draftId, url: `https://zhuanlan.zhihu.com/p/${draftId}` };
      }
      // Keep editor tab open so user can confirm topic/verification if Zhihu prompted
      await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
      return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId, url: draftUrl };
    } catch {
      return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId, url: draftUrl };
    }
  });
}

// ─── 2. 微博头条文章 (Weibo) ──────────────────────────────────────
const WEIBO_RULES = [
  { urlFilter: "*://card.weibo.com/*", headers: { Origin: "https://card.weibo.com", Referer: "https://card.weibo.com/article/v5/editor" } },
  { urlFilter: "*://picupload.weibo.com/*", headers: { Origin: "https://weibo.com", Referer: "https://weibo.com/" } },
];

function weiboReqId(uid = "0") {
  const base = btoa(`${uid}&${Date.now()}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let s = base;
  while (s.length < 43) s += chars[Math.floor(Math.random() * chars.length)];
  return s.slice(0, 43);
}

async function resolveWeiboUid() {
  const res = await fetchWithTimeout("https://card.weibo.com/article/v5/editor");
  const html = await res.text();
  const raw = html.match(/config:\s*JSON\.parse\('(.+?)'\)/)?.[1];
  if (!raw) return null;
  const parsed = JSON.parse(raw.replace(/\\'/g, "'").replace(/\\\\/g, "\\"));
  return parsed?.uid ? String(parsed.uid) : null;
}

async function weiboPostForm(url, data, rid) {
  const res = await fetchWithTimeout(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      accept: "application/json, text/plain, */*",
      "X-Requested-With": "XMLHttpRequest",
      "SN-REQID": rid,
    },
    body: new URLSearchParams(data).toString(),
  });
  return readJson(res, "微博请求失败");
}

async function uploadWeiboImage(uid, imgUrl) {
  if (imgUrl.startsWith("data:")) {
    const blob = await downloadImageBlob(imgUrl);
    const rid = weiboReqId(uid);
    const res = await fetchWithTimeout(
      `https://picupload.weibo.com/interface/pic_upload.php?app=miniblog&s=json&p=1&data=1&url=&markpos=1&logo=0&nick=&file_source=4&_rid=${rid}`,
      { method: "POST", body: blob },
    );
    const json = await readJson(res, "微博图片直传失败");
    const pid = json?.data?.pics?.pic_1?.pid;
    if (!pid) throw new Error("微博图片缺少 pid");
    return { url: `https://wx3.sinaimg.cn/large/${pid}.jpg`, attrs: { "data-pid": pid } };
  }
  const rid = weiboReqId(uid);
  await weiboPostForm(
    `https://card.weibo.com/article/v5/aj/editor/plugins/asyncuploadimg?uid=${uid}&_rid=${rid}`,
    { "urls[0]": imgUrl },
    rid,
  ).catch(() => {});
  for (let i = 0; i < 20; i += 1) {
    const pollRid = weiboReqId(uid);
    const info = await weiboPostForm(
      `https://card.weibo.com/article/v5/aj/editor/plugins/asyncimginfo?uid=${uid}&_rid=${pollRid}`,
      { "urls[0]": imgUrl },
      pollRid,
    );
    const task = info?.data?.[0];
    if (task?.task_status_code === 1 && task.pid) {
      return { url: `https://wx3.sinaimg.cn/large/${task.pid}.jpg`, attrs: { "data-pid": task.pid } };
    }
    if (task?.task_status_code === 2) break;
    await delay(900);
  }
  const blob = await downloadImageBlob(imgUrl);
  const fallbackRid = weiboReqId(uid);
  const res = await fetchWithTimeout(
    `https://picupload.weibo.com/interface/pic_upload.php?app=miniblog&s=json&p=1&data=1&url=&markpos=1&logo=0&nick=&file_source=4&_rid=${fallbackRid}`,
    { method: "POST", body: blob },
  );
  const json = await readJson(res, "微博图片上传失败");
  const pid = json?.data?.pics?.pic_1?.pid;
  if (!pid) throw new Error("微博图片转存未返回 pid");
  return { url: `https://wx3.sinaimg.cn/large/${pid}.jpg`, attrs: { "data-pid": pid } };
}

export async function syncWeibo(article, { mode = "draft", onProgress } = {}) {
  return withHeaderRules(WEIBO_RULES, async () => {
    onProgress?.({ stage: "checking_auth", message: "正在验证微博创作者身份…" });
    const uid = await resolveWeiboUid();
    if (!uid) throw new Error("LOCAL_SESSION_MISSING");

    const title = (article.title || "未命名文章").slice(0, 32);
    onProgress?.({ stage: "creating_draft", message: "正在初始化微博头条文章草稿…" });
    const createRid = weiboReqId(uid);
    const created = await weiboPostForm(
      `https://card.weibo.com/article/v5/aj/editor/draft/create?uid=${uid}&_rid=${createRid}`,
      {},
      createRid,
    );
    const draftId = created?.data?.id;
    if (Number(created?.code) !== 100000 || !draftId) {
      throw new Error(created?.msg || "创建微博草稿失败");
    }

    onProgress?.({ stage: "uploading_images", message: "正在转存微博文章图片…" });
    let html = (article.html || `<p>${article.markdown || ""}</p>`).replace(/>\s+</g, "><");
    html = await rehostHtmlImages(html, (u) => uploadWeiboImage(uid, u), {
      skipPatterns: ["sinaimg.cn", "sinaimg.com"],
      onImageProgress: (cur, tot) =>
        onProgress?.({ stage: "uploading_images", current: cur, total: tot, message: `转存微博图片 ${cur}/${tot}` }),
    });
    html = html.replace(/<p[^>]*>\s*(<figure[^>]*>[\s\S]*?<\/figure>|<img\b[^>]*>)\s*<\/p>/gi, "$1");
    html = html.replace(/(<figure[^>]*>[\s\S]*?<\/figure>)|(<img\b[^>]*>)/gi, (m, fig, img) =>
      fig ? m : `<figure class="image">${img}</figure>`,
    );

    let coverUrl = "";
    const rawCover = article.cover || extractFirstImageSrc(html);
    if (rawCover) {
      try {
        coverUrl = rawCover.includes("sinaimg.") ? rawCover : (await uploadWeiboImage(uid, rawCover)).url;
      } catch {
        // Optional cover
      }
    }

    const isDirect = mode === "publish";
    onProgress?.({ stage: "saving_draft", message: "正在保存微博头条文章草稿…" });
    const saveRid = weiboReqId(uid);
    const saved = await weiboPostForm(
      `https://card.weibo.com/article/v5/aj/editor/draft/save?uid=${uid}&id=${draftId}&_rid=${saveRid}`,
      {
        id: String(draftId),
        title,
        subtitle: "",
        type: "",
        status: "0",
        publish_at: "",
        error_msg: "",
        error_code: "0",
        collection: "[]",
        free_content: "",
        content: html,
        cover: coverUrl,
        summary: (article.summary || "").slice(0, 120),
        writer: "",
        extra: isDirect ? "[]" : "null",
        is_word: "0",
        is_markdown: "0",
        article_recommend: isDirect ? "{}" : "[]",
        follow_to_read: "1",
        isreward: "1",
        pay_setting: isDirect
          ? '{"ispay":0,"isvclub":0,"is_single_pay":0,"single_price":0}'
          : '{"ispay":0,"isvclub":0}',
        source: isDirect ? "" : "0",
        action: isDirect ? "2" : "1",
        content_type: "0",
        save: "1",
        ...(isDirect
          ? {
              publish_local_at: "",
              timestamp: "",
              is_article_free: "0",
              only_render_h5: "0",
              is_ai_plugins: "0",
              is_aigc_used: "0",
              is_v4: "1",
              is_single_pay_new: "0",
              money: "0",
              is_vclub_single_pay: "0",
              vclub_single_pay_money: "0",
              ver: "4.0",
              _rid: saveRid,
            }
          : {}),
      },
      saveRid,
    );
    if (String(saved?.code) !== "100000") {
      throw new Error(saved?.msg || "保存微博草稿失败");
    }

    const draftUrl = `https://card.weibo.com/article/v5/editor#/draft/${draftId}`;
    if (!isDirect) {
      return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: String(draftId), url: draftUrl };
    }

    onProgress?.({ stage: "publishing", message: "正在正式发布微博头条文章…" });
    const pubRid = weiboReqId(uid);
    const pub = await weiboPostForm(
      `https://card.weibo.com/article/v5/aj/editor/draft/publish?uid=${uid}&id=${draftId}&_rid=${pubRid}`,
      {
        rank: "0",
        mblog_statement: "0",
        sync_wb: "0",
        is_original: "0",
        follow_official: "0",
        text: `发布了头条文章：《${title}》 `,
        time: "",
        id: String(draftId),
        timestamp: "",
        only_render_h5: "0",
        is_aigc_used: "0",
        follow_to_read: "1",
        mpkey: "0",
        uid,
        ver: "4.0",
        support_all_tag: "1",
      },
      pubRid,
    );
    if (String(pub?.code) === "100000" && pub?.data?.url) {
      const finalUrl = pub.data.url.startsWith("//") ? `https:${pub.data.url}` : pub.data.url;
      return { ok: true, deliveryMode: "api_publish", draftOnly: false, draftId: String(draftId), url: finalUrl };
    }
    return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: String(draftId), url: draftUrl };
  });
}

// ─── 3. 简书 (Jianshu) ────────────────────────────────────────────
const JIANSHU_RULES = [
  { urlFilter: "*://www.jianshu.com/*", headers: { Origin: "https://www.jianshu.com", Referer: "https://www.jianshu.com/writer" } },
];

async function uploadJianshuImage(imgUrl) {
  const blob = await downloadImageBlob(imgUrl);
  const filename = imageFilenameFromUrl(imgUrl, blob.type);
  const tokRes = await fetchWithTimeout(
    `https://www.jianshu.com/upload_images/token.json?filename=${encodeURIComponent(filename)}`,
    { headers: { Accept: "application/json" } },
  );
  const tok = await readJson(tokRes, "获取简书图片凭证失败");
  if (!tok?.token || !tok?.key) throw new Error("简书图片凭证不完整");
  const fd = new FormData();
  fd.append("token", tok.token);
  fd.append("key", tok.key);
  fd.append("file", blob, filename);
  fd.append("x:protocol", "https");
  const upRes = await fetchWithTimeout("https://upload.qiniup.com/", {
    method: "POST",
    credentials: "omit",
    body: fd,
  });
  const up = await readJson(upRes, "上传简书图片失败");
  if (!up?.url) throw new Error("简书图片上传缺少 url");
  const url = up.url.startsWith("//") ? `https:${up.url}` : up.url.replace(/^http:\/\//i, "https://");
  return { url };
}

export async function syncJianshu(article, { mode = "draft", onProgress } = {}) {
  return withHeaderRules(JIANSHU_RULES, async () => {
    onProgress?.({ stage: "checking_auth", message: "正在验证简书登录状态…" });
    const basic = await readJson(
      await fetchWithTimeout("https://www.jianshu.com/settings/basic.json", { headers: { Accept: "application/json" } }),
      "检查简书登录状态失败",
    );
    if (!basic?.data?.nickname) throw new Error("LOCAL_SESSION_MISSING");

    onProgress?.({ stage: "creating_draft", message: "正在获取简书文集并创建草稿…" });
    const notebooks = await readJson(
      await fetchWithTimeout("https://www.jianshu.com/author/notebooks", { headers: { Accept: "application/json" } }),
      "获取简书文集失败",
    );
    if (!Array.isArray(notebooks) || notebooks.length === 0) {
      throw new Error("未找到简书文集，请先在简书创建一个文集");
    }
    const notebookId = String(notebooks[0].id);
    const title = article.title || "未命名文章";
    const note = await readJson(
      await fetchWithTimeout("https://www.jianshu.com/author/notes", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ at_bottom: false, notebook_id: notebookId, title }),
      }),
      "创建简书草稿失败",
    );
    if (!note?.id) throw new Error("创建简书草稿未返回 ID");
    const noteId = String(note.id);

    onProgress?.({ stage: "uploading_images", message: "正在转存简书正文图片…" });
    const html = await rehostHtmlImages(article.html || `<p>${article.markdown || ""}</p>`, uploadJianshuImage, {
      skipPatterns: ["jianshu.com", "jianshuapi.com", "upload-images.jianshu.io"],
      onImageProgress: (cur, tot) =>
        onProgress?.({ stage: "uploading_images", current: cur, total: tot, message: `上传简书图片 ${cur}/${tot}` }),
    });

    onProgress?.({ stage: "saving_draft", message: "正在保存简书草稿正文…" });
    await readJson(
      await fetchWithTimeout(`https://www.jianshu.com/author/notes/${encodeURIComponent(noteId)}`, {
        method: "PUT",
        headers: { Accept: "application/json", "Content-Type": "application/json; charset=UTF-8" },
        body: JSON.stringify({ id: noteId, autosave_control: 1, title, content: html }),
      }),
      "更新简书草稿失败",
    );
    const draftUrl = `https://www.jianshu.com/writer#/notebooks/${encodeURIComponent(notebookId)}/notes/${encodeURIComponent(noteId)}`;

    if (mode !== "publish") {
      return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: noteId, url: draftUrl };
    }

    onProgress?.({ stage: "publishing", message: "正在发布简书文章…" });
    const pubRes = await fetchWithTimeout(`https://www.jianshu.com/author/notes/${encodeURIComponent(noteId)}/publicize`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: "{}",
    });
    const pub = await readJson(pubRes, "发布简书文章失败");
    if (pub?.last_compiled_at && note.slug) {
      return { ok: true, deliveryMode: "api_publish", draftOnly: false, draftId: noteId, url: `https://www.jianshu.com/p/${note.slug}` };
    }
    return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: noteId, url: draftUrl };
  });
}

// ─── 4. 百家号 (Baijiahao) ────────────────────────────────────────
const BJH_RULES = [
  { urlFilter: "*://baijiahao.baidu.com/*", headers: { Origin: "https://baijiahao.baidu.com", Referer: "https://baijiahao.baidu.com/" } },
];
const BJH_APP_ID = "1589639493090961";

const BJH_AUTH_MS = 30000;
const BJH_TRANSFER_MS = 60000;

async function uploadBaijiahaoImage(authToken, imgUrl) {
  const blob = await downloadImageBlob(imgUrl, BJH_TRANSFER_MS, "下载百家号正文图片");
  const fd = new FormData();
  fd.append("media", blob, imageFilenameFromUrl(imgUrl, blob.type));
  fd.append("type", "image");
  fd.append("app_id", BJH_APP_ID);
  fd.append("is_waterlog", "1");
  fd.append("save_material", "1");
  fd.append("no_compress", "0");
  fd.append("is_events", "");
  fd.append("article_type", "news");
  const res = await fetchWithTimeout("https://baijiahao.baidu.com/materialui/picture/uploadProxy", {
    method: "POST",
    headers: { token: authToken },
    body: fd,
  }, BJH_TRANSFER_MS, "上传百家号图片");
  const json = await readJson(res, "上传百家号图片失败");
  const rawUrl = json?.ret?.https_url || json?.ret?.url;
  if (!rawUrl) throw new Error(json?.errmsg || "百家号图片未返回地址");
  return { url: rawUrl.startsWith("//") ? `https:${rawUrl}` : rawUrl };
}

async function uploadBaijiahaoCover(authToken, imgUrl) {
  const blob = await downloadImageBlob(imgUrl, BJH_TRANSFER_MS, "下载百家号封面");
  const dataUri = await blobToDataUri(blob);
  const base64 = dataUri.slice(dataUri.indexOf(",") + 1);
  const res = await fetchWithTimeout("https://baijiahao.baidu.com/pcui/picture/processproxy", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", token: authToken },
    body: new URLSearchParams({ "action[0]": "save", base64: `,${base64}` }),
  }, BJH_TRANSFER_MS, "上传百家号封面");
  const json = await readJson(res, "上传百家号封面失败");
  const rawUrl = json?.ret?.https_url || json?.ret?.url || json?.ret?.original_url;
  if (!rawUrl) return "";
  return rawUrl.startsWith("//") ? `https:${rawUrl}` : rawUrl;
}

export async function syncBaijiahao(article, { mode = "draft", onProgress } = {}) {
  return withHeaderRules(BJH_RULES, async () => {
    onProgress?.({ stage: "checking_auth", message: "正在验证百家号登录状态…" });
    const appInfo = await readJson(
      await fetchWithTimeout(`https://baijiahao.baidu.com/builder/app/appinfo?_=${Date.now()}`, {}, BJH_AUTH_MS, "验证百家号登录状态"),
      "检查百家号登录失败",
    );
    if (!appInfo?.data?.user?.userid) throw new Error("LOCAL_SESSION_MISSING");

    const editPage = await fetchWithTimeout("https://baijiahao.baidu.com/builder/rc/edit", {}, BJH_AUTH_MS, "获取百家号发布凭证");
    if (!editPage.ok) throw new Error(`获取百家号凭证失败: HTTP ${editPage.status}`);
    const authToken = (await editPage.text()).match(/window\.__BJH__INIT__AUTH__\s*=\s*['"]([^'"]+)['"]/)?.[1];
    if (!authToken) throw new Error("未能提取百家号发布凭证，请重新登录百家号");

    onProgress?.({ stage: "uploading_images", message: "正在转存百家号正文图片…" });
    let html = (article.html || `<p>${article.markdown || ""}</p>`)
      .replace(/<!doctype\b[^>]*>/gi, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<(script|style|iframe)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");

    html = await rehostHtmlImages(html, (u) => uploadBaijiahaoImage(authToken, u), {
      skipPatterns: ["baijiahao.baidu.com", "bdstatic.com", "bcebos.com"],
      onImageProgress: (cur, tot) =>
        onProgress?.({ stage: "uploading_images", current: cur, total: tot, message: `上传百家号图片 ${cur}/${tot}` }),
    });

    let coverUrl = "";
    const coverCandidate = article.cover || extractFirstImageSrc(html);
    if (coverCandidate) {
      try {
        coverUrl = await uploadBaijiahaoCover(authToken, coverCandidate);
      } catch {
        // Optional cover on draft
      }
    }

    onProgress?.({ stage: "saving_draft", message: "正在保存百家号草稿…" });
    const title = (article.title || "未命名文章").slice(0, 64);
    const params = new URLSearchParams({
      type: "news",
      title,
      content: html,
      feed_cat: "1",
      len: String(html.length),
      activity_list: JSON.stringify([{ id: 408, is_checked: 0 }]),
      source_reprinted_allow: "0",
      abstract_from: "1",
      isBeautify: "false",
      usingImgFilter: "false",
      first_exclusive_publish_v2: "3",
      subtitle: "",
      bjhtopic_id: "",
      bjhtopic_info: "",
    });
    if (coverUrl) {
      const covers = [{ src: coverUrl, cropData: {}, machine_chooseimg: 0, isLegal: 0, cover_source_tag: "local" }];
      params.set("cover_image_source[wide_cover_image_source]", "local");
      params.set("cover_layout", "one");
      params.set("cover_images", JSON.stringify(covers));
      params.set("_cover_images_map", JSON.stringify([{ src: coverUrl, origin_src: coverUrl }]));
      params.set("source", "upload");
      params.set("cover_source", "upload");
    }

    const saveRes = await fetchWithTimeout("https://baijiahao.baidu.com/pcui/article/save?callback=bjhdraft", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", token: authToken },
      body: params,
    }, BJH_TRANSFER_MS, "保存百家号草稿");
    const saved = await readJsonp(saveRes, "保存百家号草稿失败");
    const articleId = saved?.ret?.article_id;
    if ((saved?.errno !== 0 && saved?.errmsg !== "success") || !articleId) {
      throw new Error(saved?.errmsg || "百家号草稿保存未返回 article_id");
    }
    const draftUrl = `https://baijiahao.baidu.com/builder/rc/edit?type=news&article_id=${encodeURIComponent(articleId)}`;
    if (mode === "publish") {
      await chrome.tabs.create({ url: draftUrl, active: true }).catch(() => {});
    }
    return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: String(articleId), url: draftUrl };
  });
}

// ─── 5. 今日头条 (Toutiao) ────────────────────────────────────────
const TOUTIAO_PUBLISH_PAGE = "https://mp.toutiao.com/profile_v4/graphic/publish";
const TOUTIAO_RULES = [
  { urlFilter: "*://mp.toutiao.com/*", headers: { Origin: "https://mp.toutiao.com", Referer: TOUTIAO_PUBLISH_PAGE } },
];

async function getToutiaoCsrf() {
  const res = await fetchWithTimeout("https://mp.toutiao.com/ttwid/check/", {
    method: "HEAD",
    headers: { "x-secsdk-csrf-request": "1", "x-secsdk-csrf-version": "1.2.22" },
  });
  if (!res.ok) throw new Error(`获取头条凭证失败: HTTP ${res.status}`);
  const token = res.headers.get("x-ware-csrf-token") || "";
  if (!token) throw new Error("未能获取头条 x-ware-csrf-token");
  return token;
}

async function uploadToutiaoImage(imgUrl) {
  const blob = await downloadImageBlob(imgUrl);
  const csrf = await getToutiaoCsrf();
  const fd = new FormData();
  fd.append("image", blob, imageFilenameFromUrl(imgUrl, blob.type));
  const res = await fetchWithTimeout(
    "https://mp.toutiao.com/spice/image?upload_source=20020002&aid=1231&device_platform=web",
    { method: "POST", headers: { "x-secsdk-csrf-token": csrf }, body: fd },
  );
  const json = await readJson(res, "上传头条图片失败");
  const d = json?.data;
  if (json?.code !== 0 || !d?.image_url || !d?.image_uri) {
    throw new Error(json?.message || "头条图片未返回地址");
  }
  return {
    url: d.image_url,
    attrs: {
      web_uri: d.image_uri,
      img_width: String(d.image_width || 0),
      img_height: String(d.image_height || 0),
    },
  };
}

// Use the creator account response for both the platform card and draft validation.
export async function getToutiaoIdentity(timeoutMs = 4000) {
  const res = await fetchWithTimeout("https://mp.toutiao.com/mp/agw/media/get_media_info", {
    cache: "no-store",
  }, timeoutMs);
  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new Error("TOUTIAO_PROFILE_UNAVAILABLE");
  const body = await res.json().catch(() => null);
  const user = body?.data?.user;
  if (Number(body?.err_no ?? 0) !== 0 || !/^[1-9]\d*$/.test(String(user?.id))) return null;
  return { nickname: user.screen_name || null, avatarUrl: user.https_avatar_url || null };
}

export async function buildToutiaoCover(article, html, upload = uploadToutiaoImage) {
  const source = article.cover?.trim() || extractFirstImageSrc(html).replace(/&amp;/g, "&");
  if (!source) return { coverType: 3, covers: [] };
  const { url, attrs } = await upload(source);
  return {
    coverType: 2,
    covers: [{
      id: "", url, uri: attrs.web_uri, ic_uri: "",
      thumb_width: Number(attrs.img_width), thumb_height: Number(attrs.img_height),
      extra: { from_content_uri: "", from_content: "0" },
    }],
  };
}

export async function syncToutiao(article, { mode = "draft", onProgress } = {}) {
  return withHeaderRules(TOUTIAO_RULES, async () => {
    onProgress?.({ stage: "checking_auth", message: "正在验证头条号登录状态…" });
    if (!await getToutiaoIdentity(15000)) throw new Error("LOCAL_SESSION_MISSING");

    let adType = "2";
    try {
      const cfg = await readJson(
        await fetchWithTimeout("https://mp.toutiao.com/mp/agw/article/new?article_type=0&format=json&compat=1&column_no="),
        "读取头条配置失败",
      );
      if (cfg?.data?.media_permissions?.can_toutiao_ad_select || Number(cfg?.data?.media?.ads_permission) > 0) {
        adType = "3";
      }
    } catch {
      // Default to standard adType "2"
    }

    let html = article.html || `<p>${article.markdown || ""}</p>`;
    const uploads = new Map();
    const upload = (src) => {
      if (!uploads.has(src)) uploads.set(src, uploadToutiaoImage(src));
      return uploads.get(src);
    };
    onProgress?.({ stage: "uploading_images", message: "正在处理头条封面…" });
    const { coverType, covers } = await buildToutiaoCover(article, html, upload);
    onProgress?.({ stage: "uploading_images", message: "正在转存头条正文图片…" });
    html = await rehostHtmlImages(html, upload, {
      skipPatterns: ["pstatp.com", "toutiao.com", "byteimg.com"],
      onImageProgress: (cur, tot) =>
        onProgress?.({ stage: "uploading_images", current: cur, total: tot, message: `上传头条图片 ${cur}/${tot}` }),
    });
    html = html.replace(/<p[^>]*>\s*(<img\b[^>]*>)\s*<\/p>/gi, "$1");
    html = html.replace(/<img\b([^>]*)>/gi, '<div class="pgc-img"><img$1><p class="pgc-img-caption"></p></div>');

    const title = article.title || "未命名文章";
    const extra = {
      content_source: 100000000402,
      content_word_cnt: html.length,
      is_multi_title: 0,
      sub_titles: [],
      gd_ext: { entrance: "", from_page: "publisher_mp", enter_from: "PC", device_platform: "mp", is_message: 0 },
    };
    const form = new URLSearchParams();
    form.append("article_type", "0");
    form.append("pgc_id", "0");
    form.append("source", "29");
    form.append("extra", JSON.stringify(extra));
    form.append("content", html);
    form.append("title", title);
    form.append("search_creation_info", JSON.stringify({ searchTopOne: 0, abstract: "", clue_id: "" }));
    form.append("title_id", `${Date.now()}_${Math.random().toString().slice(2, 14)}`);
    form.append("mp_editor_stat", "{}");
    form.append("is_refute_rumor", "0");
    form.append("save", "0");
    form.append("entrance", "");
    form.append("timer_status", "0");
    form.append("timer_time", "");
    form.append("educluecard", "");
    form.append("draft_form_data", JSON.stringify({ coverType }));
    form.append("pgc_feed_covers", JSON.stringify(covers));
    form.append("article_ad_type", adType);
    form.append("is_fans_article", "0");
    form.append("govern_forward", "0");
    form.append("praise", "0");
    form.append("disable_praise", "0");
    form.append("tree_plan_article", "0");
    form.append("claim_exclusive", "0");

    onProgress?.({ stage: "saving_draft", message: "正在通过头条创作环境保存草稿…" });
    const tabHandle = await ensureCreatorTab("https://mp.toutiao.com/profile_v4/graphic/publish*", TOUTIAO_PUBLISH_PAGE);
    try {
      const resp = await runInTab(
        tabHandle.tabId,
        async (endpoint, bodyStr) => {
          try {
            const r = await fetch(endpoint, {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: bodyStr,
            });
            const text = await r.text();
            return { ok: r.ok, status: r.status, data: JSON.parse(text) };
          } catch (e) {
            return { ok: false, error: e?.message || String(e) };
          }
        },
        ["https://mp.toutiao.com/mp/agw/article/publish?source=mp&type=article&aid=1231", form.toString()],
      );
      const pgcId = resp?.data?.data?.pgc_id;
      if (!resp?.ok || resp?.data?.err_no !== 0 || !pgcId) {
        throw new Error(resp?.data?.message || resp?.error || "保存头条草稿失败");
      }
      const draftUrl = `${TOUTIAO_PUBLISH_PAGE}?pgc_id=${encodeURIComponent(pgcId)}`;
      if (mode === "publish") {
        await chrome.tabs.create({ url: draftUrl, active: true }).catch(() => {});
      }
      return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: String(pgcId), url: draftUrl };
    } finally {
      await closeTabIfCreated(tabHandle);
    }
  });
}

// ─── 6. 哔哩哔哩专栏 (Bilibili) ──────────────────────────────────
const BILI_RULES = [
  { urlFilter: "*://api.bilibili.com/*", headers: { Origin: "https://member.bilibili.com", Referer: "https://member.bilibili.com/" } },
];

async function uploadBilibiliImage(csrf, imgUrl) {
  const blob = await downloadImageBlob(imgUrl);
  const fd = new FormData();
  fd.append("binary", blob, imageFilenameFromUrl(imgUrl, blob.type));
  fd.append("csrf", csrf);
  const res = await fetchWithTimeout("https://api.bilibili.com/x/article/creative/article/upcover", {
    method: "POST",
    body: fd,
  });
  const json = await readJson(res, "上传B站图片失败");
  if (json?.code !== 0 || !json?.data?.url) {
    throw new Error(json?.message || "B站图片上传未返回地址");
  }
  return {
    url: json.data.url.replace(/^http:\/\//i, "https://"),
    attrs: json.data.size ? { size: String(json.data.size) } : undefined,
  };
}

export async function syncBilibili(article, { mode = "draft", onProgress } = {}) {
  return withHeaderRules(BILI_RULES, async () => {
    onProgress?.({ stage: "checking_auth", message: "正在验证哔哩哔哩登录状态…" });
    const nav = await readJson(
      await fetchWithTimeout("https://api.bilibili.com/x/web-interface/nav?build=0&mobi_app=web"),
      "检查B站登录失败",
    );
    if (nav?.code !== 0 || !nav?.data?.isLogin) throw new Error("LOCAL_SESSION_MISSING");

    const csrf = await getCookieValue("bilibili.com", "bili_jct");
    if (!csrf) throw new Error("未能读取哔哩哔哩 CSRF Token (bili_jct)");

    onProgress?.({ stage: "uploading_images", message: "正在转存哔哩哔哩专栏图片…" });
    let html = article.html || `<p>${article.markdown || ""}</p>`;
    html = await rehostHtmlImages(html, (u) => uploadBilibiliImage(csrf, u), {
      skipPatterns: ["hdslb.com", "bilibili.com", "biliimg.com"],
      onImageProgress: (cur, tot) =>
        onProgress?.({ stage: "uploading_images", current: cur, total: tot, message: `上传B站图片 ${cur}/${tot}` }),
    });

    onProgress?.({ stage: "saving_draft", message: "正在保存哔哩哔哩专栏草稿…" });
    const form = new URLSearchParams({
      tid: "4",
      title: (article.title || "未命名文章").slice(0, 80),
      content: html,
      summary: (article.summary || "").slice(0, 230),
      csrf,
      save: "0",
      pgc_id: "0",
    });
    const res = await fetchWithTimeout("https://api.bilibili.com/x/article/creative/draft/addupdate", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
      body: form.toString(),
    });
    const saved = await readJson(res, "保存B站草稿失败");
    const aid = saved?.data?.aid;
    if (saved?.code !== 0 || !aid) {
      throw new Error(saved?.message || "保存B站专栏草稿未返回 aid");
    }
    const draftUrl = `https://member.bilibili.com/platform/upload/text/edit?aid=${encodeURIComponent(aid)}`;
    if (mode === "publish") {
      await chrome.tabs.create({
        url: `https://member.bilibili.com/platform/upload/text/new-edit?aid=${encodeURIComponent(aid)}`,
        active: true,
      }).catch(() => {});
    }
    return { ok: true, deliveryMode: "api_draft", draftOnly: true, draftId: String(aid), url: draftUrl };
  });
}
