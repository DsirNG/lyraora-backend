import {
  blobToBase64,
  closeTabIfCreated,
  crc32Hex,
  delay,
  downloadImageBlob,
  ensureCreatorTab,
  fetchWithTimeout,
  getCookieValue,
  readJson,
  rehostMarkdownImages,
  runInTab,
  shortText,
  signAwsV4,
  waitForTabComplete,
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

const DOUYIN_IMAGE_UPLOAD_PAGE = "https://creator.douyin.com/creator-micro/content/upload?default-tab=3&enter_from=publish";

function decodeHtmlEntitiesForDouyin(val = "") {
  return String(val)
    .replace(/&amp;|&#38;|&#x26;/gi, "&")
    .replace(/&quot;|&#34;|&#x22;/gi, '"')
    .replace(/&#39;|&#x27;|&apos;/gi, "'")
    .replace(/&lt;|&#60;|&#x3c;/gi, "<")
    .replace(/&gt;|&#62;|&#x3e;/gi, ">");
}

function extractArticleImageUrls(article = {}) {
  const md = String(article.markdown || "");
  const html = String(article.html || "");
  const seen = new Set();
  const urls = [];
  const pushUrl = (raw) => {
    const cleaned = decodeHtmlEntitiesForDouyin(raw || "").trim();
    if (!cleaned || !/^(https?:\/\/|data:image\/)/i.test(cleaned)) return;
    if (seen.has(cleaned)) return;
    seen.add(cleaned);
    urls.push(cleaned);
  };

  const mdImgRegex = /!\[[^\]]*\]\((https?:\/\/[^)\s]+|data:image\/[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)/gi;
  const htmlImgRegex = /<img\b[^>]*?\bsrc=(["'])(https?:\/\/[^"']+|data:image\/[^"']+)\1[^>]*>/gi;

  for (const m of md.matchAll(mdImgRegex)) pushUrl(m[1]);
  for (const m of md.matchAll(htmlImgRegex)) pushUrl(m[2]);
  if (urls.length === 0) {
    for (const m of html.matchAll(htmlImgRegex)) pushUrl(m[2]);
  }
  if (article.cover) {
    const cover = decodeHtmlEntitiesForDouyin(article.cover).trim();
    if (cover && /^(https?:\/\/|data:image\/)/i.test(cover) && !seen.has(cover)) {
      seen.add(cover);
      urls.unshift(cover);
    }
  }
  return urls;
}

function buildDouyinImageTextDesc(article = {}) {
  const title = String(article.title || "").trim();
  const rawSummary = String(article.summary || "").trim();
  const rawMd = String(article.markdown || "")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, "")
    .replace(/<img\b[^>]*>/gi, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`>#]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  let body = rawSummary || rawMd;
  if (title && body.startsWith(title)) {
    body = body.slice(title.length).trim();
  }
  const tags = Array.isArray(article.tags)
    ? article.tags
        .map((t) => String(t || "").trim().replace(/^#+/, ""))
        .filter(Boolean)
        .slice(0, 5)
        .map((t) => `#${t}`)
    : [];
  const tagLine = tags.length > 0 ? `\n${tags.join(" ")}` : "";
  const maxBodyLen = Math.max(0, 980 - tagLine.length);
  return `${body.slice(0, maxBodyLen).trim()}${tagLine}`.trim();
}

function guessImageExt(mimeType = "") {
  const lower = String(mimeType).toLowerCase();
  if (lower.includes("png")) return "png";
  if (lower.includes("webp")) return "webp";
  if (lower.includes("gif")) return "gif";
  return "jpg";
}

function checkDouyinAbort(signal) {
  if (signal?.aborted) throw new Error("LOCAL_SYNC_CANCELLED");
}

async function clickDouyinActionButton(tabId, buttonText, { maxAttempts = 40, signal } = {}) {
  for (let i = 0; i < maxAttempts; i += 1) {
    checkDouyinAbort(signal);
    const clicked = await runInTab(
      tabId,
      (targetText) => {
        const buttons = [...document.querySelectorAll("button")];
        const btn = buttons.find((el) => {
          const text = (el.textContent || "").trim();
          if (text !== targetText) return false;
          const style = window.getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden") return false;
          if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
          if (el.className && /disabled/i.test(String(el.className))) return false;
          return true;
        });
        if (!btn) return { clicked: false };
        btn.click();
        return { clicked: true, url: window.location.href };
      },
      [buttonText],
    ).catch(() => null);
    if (clicked?.clicked) return clicked;
    await delay(500);
  }
  return { clicked: false };
}

async function syncDouyinImageText(article, { mode = "draft", onProgress, signal } = {}) {
  checkDouyinAbort(signal);
  onProgress?.({ stage: "checking_auth", message: "正在验证抖音创作服务平台登录状态…" });
  const assistCookie = await getCookieValue("douyin.com", "passport_assist_user");
  const sessionCookie =
    assistCookie ||
    (await getCookieValue("douyin.com", "sessionid")) ||
    (await getCookieValue("douyin.com", "sessionid_ss"));
  if (!sessionCookie) throw new Error("LOCAL_SESSION_MISSING");
  checkDouyinAbort(signal);

  const imageUrls = extractArticleImageUrls(article);
  if (imageUrls.length === 0) {
    throw new Error("抖音图文模式需要文章至少包含 1 张图片，请切换为「长文」模式或先添加图片");
  }

  onProgress?.({ stage: "opening_editor", message: "正在后台打开抖音发布图文页面…" });
  const createdTab = await chrome.tabs.create({ url: DOUYIN_IMAGE_UPLOAD_PAGE, active: false });
  const tabId = createdTab.id;
  try {
    await waitForTabComplete(tabId, 30000);
    checkDouyinAbort(signal);

    let uploadInputReady = false;
    for (let i = 0; i < 30; i += 1) {
      checkDouyinAbort(signal);
      const check = await runInTab(tabId, () => {
        const inputs = [...document.querySelectorAll('input[type="file"]')];
        const isVideoOnly = (el) => /video/i.test(el.accept || "") && !/image|jpe?g|png/i.test(el.accept || "");
        const isCoverInput = (el) => {
          let cur = el.parentElement;
          for (let depth = 0; cur && depth < 6; depth += 1, cur = cur.parentElement) {
            const text = (cur.textContent || "").trim();
            if (text.includes("封面设置") || text.includes("选择一张图片作为封面")) return true;
          }
          return false;
        };
        const imgInput = inputs.find((el) => !isVideoOnly(el) && !isCoverInput(el) && el.multiple)
          || inputs.find((el) => !isVideoOnly(el) && !isCoverInput(el) && /image|jpe?g|png/i.test(el.accept || ""))
          || inputs.find((el) => !isVideoOnly(el) && !isCoverInput(el));
        if (!imgInput) return { ready: false };
        window.__dinqorPendingFiles = [];
        return { ready: true };
      }).catch(() => null);
      if (check?.ready) {
        uploadInputReady = true;
        break;
      }
      await delay(500);
    }
    if (!uploadInputReady) {
      throw new Error("未找到抖音图文上传控件，请确认已在抖音创作服务平台登录后重试");
    }

    // Download images concurrently (4 at a time), keep original order, then stream into tab one by one.
    const downloaded = new Array(imageUrls.length).fill(null);
    let nextIdx = 0;
    let doneCount = 0;
    const concurrency = Math.min(4, imageUrls.length);
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (nextIdx < imageUrls.length) {
          checkDouyinAbort(signal);
          const idx = nextIdx;
          nextIdx += 1;
          try {
            const blob = await downloadImageBlob(imageUrls[idx]);
            checkDouyinAbort(signal);
            const mimeType = blob.type || "image/jpeg";
            const base64 = await blobToBase64(blob);
            downloaded[idx] = {
              name: `slide-${String(idx + 1).padStart(2, "0")}.${guessImageExt(mimeType)}`,
              mimeType,
              base64,
            };
          } catch (err) {
            if (err?.message === "LOCAL_SYNC_CANCELLED" || signal?.aborted) {
              throw new Error("LOCAL_SYNC_CANCELLED");
            }
            console.warn("[dinqor-connector] douyin image download failed:", err?.message || err);
          } finally {
            doneCount += 1;
            if (!signal?.aborted) {
              onProgress?.({
                stage: "uploading_images",
                current: doneCount,
                total: imageUrls.length,
                message: `准备抖音图文图片 ${doneCount}/${imageUrls.length}`,
              });
            }
          }
        }
      }),
    );
    checkDouyinAbort(signal);

    const validFiles = downloaded.filter(Boolean);
    if (validFiles.length === 0) {
      throw new Error("文章图片下载失败，无法上传到抖音图文");
    }

    onProgress?.({ stage: "uploading_images", message: `正在注入 ${validFiles.length} 张图片到抖音发布页…` });
    for (let i = 0; i < validFiles.length; i += 1) {
      checkDouyinAbort(signal);
      const file = validFiles[i];
      await runInTab(
        tabId,
        async (name, mimeType, base64) => {
          const bin = atob(base64);
          const bytes = new Uint8Array(bin.length);
          for (let k = 0; k < bin.length; k += 1) bytes[k] = bin.charCodeAt(k);
          const lowerMime = String(mimeType || "").toLowerCase().split(";")[0].trim();
          let finalFile = null;
          // Douyin image-text uploader reliably accepts JPEG/PNG; transcode WebP/AVIF/GIF/unknown via canvas.
          if (lowerMime === "image/jpeg" || lowerMime === "image/jpg" || lowerMime === "image/png") {
            const normalizedMime = lowerMime === "image/jpg" ? "image/jpeg" : lowerMime;
            finalFile = new File([bytes], name, { type: normalizedMime });
          } else {
            try {
              const rawBlob = new Blob([bytes], { type: lowerMime || "image/jpeg" });
              const bitmap = await createImageBitmap(rawBlob);
              const canvas = document.createElement("canvas");
              canvas.width = bitmap.width;
              canvas.height = bitmap.height;
              const ctx = canvas.getContext("2d");
              ctx.fillStyle = "#ffffff";
              ctx.fillRect(0, 0, canvas.width, canvas.height);
              ctx.drawImage(bitmap, 0, 0);
              bitmap.close?.();
              const jpegBlob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
              if (jpegBlob) {
                const jpgName = name.replace(/\.[^.]+$/, "") + ".jpg";
                finalFile = new File([jpegBlob], jpgName, { type: "image/jpeg" });
              }
            } catch {
              // Fall back to original bytes if canvas transcoding is unavailable.
            }
          }
          if (!finalFile) {
            finalFile = new File([bytes], name, { type: lowerMime || "image/jpeg" });
          }
          if (!Array.isArray(window.__dinqorPendingFiles)) window.__dinqorPendingFiles = [];
          window.__dinqorPendingFiles.push(finalFile);
        },
        [file.name, file.mimeType, file.base64],
      );
    }

    checkDouyinAbort(signal);
    const baseline = await runInTab(tabId, () => {
      const countPreviews = () =>
        document.querySelectorAll(
          'img[src^="blob:"], [class*="upload"] img[src^="http"], [class*="preview"] img, [class*="image-list"] img, [class*="pic"] img[src^="blob:"]',
        ).length;
      const hasEmptyPrompt = () =>
        [...document.querySelectorAll("div, span, p")].some((el) => {
          const text = (el.textContent || "").trim();
          if (!text.includes("或直接将图片文件拖入此区域")) return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });
      return { previewCount: countPreviews(), hadEmptyPrompt: hasEmptyPrompt() };
    }).catch(() => ({ previewCount: 0, hadEmptyPrompt: true }));

    const triggered = await runInTab(tabId, () => {
      const inputs = [...document.querySelectorAll('input[type="file"]')];
      const isVideoOnly = (el) => /video/i.test(el.accept || "") && !/image|jpe?g|png/i.test(el.accept || "");
      const isCoverInput = (el) => {
        let cur = el.parentElement;
        for (let depth = 0; cur && depth < 6; depth += 1, cur = cur.parentElement) {
          const text = (cur.textContent || "").trim();
          if (text.includes("封面设置") || text.includes("选择一张图片作为封面")) return true;
        }
        return false;
      };
      const isInDropArea = (el) => {
        let cur = el.parentElement;
        for (let depth = 0; cur && depth < 8; depth += 1, cur = cur.parentElement) {
          const text = (cur.textContent || "").trim();
          if (text.includes("拖入此区域") || text.includes("上传图文") || text.includes("上传图片")) {
            const rect = cur.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) return true;
          }
        }
        return false;
      };
      const candidates = inputs.filter((el) => !isVideoOnly(el) && !isCoverInput(el));
      const imgInput =
        candidates.find((el) => el.multiple && isInDropArea(el)) ||
        candidates.find((el) => isInDropArea(el)) ||
        candidates.find((el) => el.multiple && /image|jpe?g|png/i.test(el.accept || "")) ||
        candidates.find((el) => el.multiple) ||
        candidates.find((el) => /image|jpe?g|png/i.test(el.accept || "")) ||
        candidates[0];
      if (!imgInput || !Array.isArray(window.__dinqorPendingFiles) || window.__dinqorPendingFiles.length === 0) {
        return { ok: false, error: "上传控件不可用" };
      }
      const dt = new DataTransfer();
      for (const f of window.__dinqorPendingFiles) dt.items.add(f);
      const filesSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "files")?.set;
      if (filesSetter) filesSetter.call(imgInput, dt.files);
      else imgInput.files = dt.files;
      imgInput._valueTracker?.setValue?.("");
      imgInput.dispatchEvent(new Event("input", { bubbles: true }));
      imgInput.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, count: dt.files.length };
    });
    if (!triggered?.ok) {
      throw new Error(triggered?.error || "向抖音图文页注入图片失败");
    }

    const checkUploadAccepted = async (attempts = 7) => {
      for (let i = 0; i < attempts; i += 1) {
        checkDouyinAbort(signal);
        const state = await runInTab(
          tabId,
          (baseCount, hadEmpty) => {
            const previewCount = document.querySelectorAll(
              'img[src^="blob:"], [class*="upload"] img[src^="http"], [class*="preview"] img, [class*="image-list"] img, [class*="pic"] img[src^="blob:"]',
            ).length;
            const emptyPromptVisible = [...document.querySelectorAll("div, span, p")].some((el) => {
              const text = (el.textContent || "").trim();
              if (!text.includes("或直接将图片文件拖入此区域")) return false;
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            });
            const hasUploadingText = (document.body?.innerText || "").includes("上传中");
            return {
              accepted: previewCount > baseCount || (hadEmpty && !emptyPromptVisible) || hasUploadingText,
              previewCount,
              emptyPromptVisible,
            };
          },
          [baseline?.previewCount ?? 0, Boolean(baseline?.hadEmptyPrompt)],
        ).catch(() => null);
        if (state?.accepted) return true;
        await delay(500);
      }
      return false;
    };

    let imagesAccepted = await checkUploadAccepted(7);
    if (!imagesAccepted) {
      // Fallback: dispatch synthetic DragEvent("drop") onto the visible upload drop zone.
      await runInTab(tabId, () => {
        if (!Array.isArray(window.__dinqorPendingFiles) || window.__dinqorPendingFiles.length === 0) return false;
        const dropTarget = [...document.querySelectorAll("div, section, label")].find((el) => {
          const text = (el.textContent || "").trim();
          if (!text.includes("拖入此区域") && !text.includes("点击上传")) return false;
          const rect = el.getBoundingClientRect();
          return rect.width >= 120 && rect.height >= 120;
        });
        if (!dropTarget) return false;
        const dt = new DataTransfer();
        for (const f of window.__dinqorPendingFiles) dt.items.add(f);
        for (const type of ["dragenter", "dragover", "drop"]) {
          const evt = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
          dropTarget.dispatchEvent(evt);
        }
        return true;
      }).catch(() => false);
      imagesAccepted = await checkUploadAccepted(12);
    }

    await runInTab(tabId, () => {
      window.__dinqorPendingFiles = [];
    }).catch(() => {});

    if (!imagesAccepted) {
      await chrome.tabs.update(tabId, { active: true }).catch(() => {});
      throw new Error("抖音图文页面未能接收上传图片，请检查已打开的抖音发布页或手动拖入图片后重试");
    }

    onProgress?.({ stage: "saving_draft", message: "正在等待抖音图文编辑页就绪并填充标题与文案…" });
    const title = String(article.title || "").trim().slice(0, 20);
    const desc = buildDouyinImageTextDesc(article);

    let editorUrl = DOUYIN_IMAGE_UPLOAD_PAGE;
    for (let i = 0; i < 60; i += 1) {
      checkDouyinAbort(signal);
      const filled = await runInTab(
        tabId,
        (postTitle, postDesc) => {
          const titleInput =
            document.querySelector('input[placeholder*="标题"]') ||
            document.querySelector('input[placeholder*="作品标题"]') ||
            document.querySelector('input[maxlength="20"]');
          const descEditor =
            document.querySelector('.zone-container[contenteditable="true"]') ||
            document.querySelector('div[contenteditable="true"][data-placeholder]') ||
            document.querySelector('div[contenteditable="true"]');
          if (!titleInput && !descEditor) return { filled: false };

          if (titleInput && postTitle) {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
            titleInput.focus();
            if (setter) setter.call(titleInput, postTitle);
            else titleInput.value = postTitle;
            titleInput.dispatchEvent(new Event("input", { bubbles: true }));
            titleInput.dispatchEvent(new Event("change", { bubbles: true }));
          }
          if (descEditor && postDesc) {
            descEditor.focus();
            try {
              document.execCommand("selectAll", false, null);
              document.execCommand("insertText", false, postDesc);
            } catch {
              descEditor.textContent = postDesc;
              descEditor.dispatchEvent(new Event("input", { bubbles: true }));
            }
          }
          return { filled: true, url: window.location.href };
        },
        [title, desc],
      ).catch(() => null);
      if (filled?.filled) {
        editorUrl = filled.url || editorUrl;
        break;
      }
      await delay(500);
    }

    if (mode === "publish") {
      onProgress?.({ stage: "publishing", message: "正在等待图片上传完成并自动发布抖音图文…" });
      await delay(1500);
      const res = await clickDouyinActionButton(tabId, "发布", { maxAttempts: 60, signal });
      if (res.clicked) {
        await delay(1500);
        await chrome.tabs.remove(tabId).catch(() => {});
        return {
          ok: true,
          deliveryMode: "editor_published",
          draftOnly: false,
          url: res.url || editorUrl,
        };
      }
    } else {
      onProgress?.({ stage: "saving_draft", message: "正在暂存抖音图文草稿…" });
      await delay(1200);
      const res = await clickDouyinActionButton(tabId, "暂存离开", { maxAttempts: 40, signal });
      if (res.clicked) {
        await delay(1500);
        await chrome.tabs.remove(tabId).catch(() => {});
        return {
          ok: true,
          deliveryMode: "editor_draft",
          draftOnly: true,
          url: res.url || editorUrl,
        };
      }
    }

    const finalTab = await chrome.tabs.get(tabId).catch(() => null);
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    return {
      ok: true,
      deliveryMode: "editor_autofill",
      draftOnly: true,
      url: finalTab?.url || editorUrl,
    };
  } catch (err) {
    if (err?.message === "LOCAL_SYNC_CANCELLED" || signal?.aborted) {
      await chrome.tabs.remove(tabId).catch(() => {});
    }
    throw err;
  }
}

export async function syncDouyin(article, { mode = "draft", format = "imageText", onProgress, signal } = {}) {
  if (format !== "longArticle") {
    return syncDouyinImageText(article, { mode, onProgress, signal });
  }
  return withHeaderRules(DOUYIN_RULES, async () => {
    checkDouyinAbort(signal);
    onProgress?.({ stage: "checking_auth", message: "正在验证抖音创作服务平台登录状态…" });
    const assistCookie = await getCookieValue("douyin.com", "passport_assist_user");
    const sessionCookie =
      assistCookie ||
      (await getCookieValue("douyin.com", "sessionid")) ||
      (await getCookieValue("douyin.com", "sessionid_ss"));
    if (!sessionCookie) throw new Error("LOCAL_SESSION_MISSING");
    checkDouyinAbort(signal);

    const tabHandle = await ensureCreatorTab("https://creator.douyin.com/*", "https://creator.douyin.com/", {
      reuseFilter: (t) => !String(t.url || "").includes("/creator-micro/content/post/"),
    });

    try {
      let sts = null;
      const imageInfoList = [];
      let md = article.markdown || article.html || "";
      const hasBodyImages = /!\[[^\]]*\]\((https?:\/\/|data:image\/)|<img\b/i.test(md);
      const hasExplicitCover = Boolean(article.cover && /^(https?:\/\/|data:image\/)/i.test(article.cover));

      if (hasBodyImages || hasExplicitCover) {
        checkDouyinAbort(signal);
        onProgress?.({ stage: "uploading_images", message: "正在申请抖音图片上传凭证…" });
        const authData = await callInDouyinTab(
          tabHandle.tabId,
          `https://creator.douyin.com/web/api/media/upload/auth/v5/?aid=${DOUYIN_AID}`,
          "GET",
        );
        if (authData?.status_code === 0 && authData?.auth) {
          sts = JSON.parse(authData.auth);
        }
        if (sts?.AccessKeyID && hasBodyImages) {
          md = await rehostMarkdownImages(md, (u) => uploadDouyinImage(tabHandle.tabId, sts, u, imageInfoList), {
            skipPatterns: ["douyin.com", "snssdk.com", "byteimg.com", "bytedanceapi.com", DOUYIN_SERVICE_ID],
            signal,
            onImageProgress: (cur, tot) =>
              onProgress?.({ stage: "uploading_images", current: cur, total: tot, message: `上传抖音图片 ${cur}/${tot}` }),
          });
        }
      }

      checkDouyinAbort(signal);
      let coverUri = imageInfoList[0]?.key || "";
      if (sts?.AccessKeyID && hasExplicitCover) {
        try {
          const uploadedCover = await uploadDouyinImage(tabHandle.tabId, sts, article.cover, imageInfoList);
          if (uploadedCover?.url) coverUri = uploadedCover.url;
        } catch {
          // Fall back to first body image if explicit cover fails to upload.
        }
      }

      const creationId = createDouyinCreationId();
      const initTimestamp = Math.floor(Date.now() / 1000);
      const title = (article.title || "未命名文章").slice(0, 30);

      checkDouyinAbort(signal);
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
                description: (article.summary || "").slice(0, 30),
                long_article: md,
                image_info: imageInfoList,
                head_poster: coverUri,
                poster: coverUri,
                text_extra: "[]",
                visibility_type: 0,
                timing: 0,
                creation_id: creationId,
                init_timestamp: initTimestamp,
                req_type: 0,
              },
            },
            cover: coverUri ? { poster: coverUri } : {},
          },
        },
      );
      if (draftResp?.status_code !== 0) {
        throw new Error(draftResp?.status_msg || "保存抖音长文草稿失败");
      }
      const draftUrl = `https://creator.douyin.com/creator-micro/content/post/article?enter_from=draft&creation_id=${encodeURIComponent(creationId)}&init_timestamp=${initTimestamp}`;
      if (mode === "publish") {
        onProgress?.({ stage: "publishing", message: "正在打开抖音长文并自动发布…" });
        const pubTab = await chrome.tabs.create({ url: draftUrl, active: true }).catch(() => null);
        if (pubTab?.id) {
          await waitForTabComplete(pubTab.id, 30000);
          await delay(1500);
          const pubRes = await clickDouyinActionButton(pubTab.id, "发布", { maxAttempts: 30, signal });
          if (pubRes.clicked) {
            return { ok: true, deliveryMode: "editor_published", draftOnly: false, draftId: creationId, url: draftUrl };
          }
        }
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
