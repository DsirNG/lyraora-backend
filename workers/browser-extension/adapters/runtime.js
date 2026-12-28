let dynamicRuleSeq = 20000;

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const shortText = (text = "", max = 180) => {
  const cleaned = String(text).replace(/\s+/g, " ").trim();
  return cleaned.length > max ? `${cleaned.slice(0, max)}...` : cleaned;
};

export async function fetchWithTimeout(url, options = {}, timeoutMs = 15000, stage = "") {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      credentials: "include",
      ...options,
      signal: controller.signal,
    });
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error(`${stage}请求超时（${Math.round(timeoutMs / 1000)}秒）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function readJson(response, label = "请求失败") {
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`${label}: HTTP ${response.status} ${shortText(raw)}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${label}: 响应不是有效 JSON (${shortText(raw)})`);
  }
}

export async function readJsonp(response, label = "请求失败") {
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`${label}: HTTP ${response.status} ${shortText(raw)}`);
  }
  const trimmed = raw.trim();
  const unwrapped = trimmed.match(/^[\w$.]+\(([\s\S]*)\);?$/)?.[1] || trimmed;
  try {
    return JSON.parse(unwrapped);
  } catch {
    throw new Error(`${label}: JSONP 解析失败 (${shortText(raw)})`);
  }
}

export async function withHeaderRules(rules, fn) {
  if (!Array.isArray(rules) || rules.length === 0 || !chrome.declarativeNetRequest?.updateDynamicRules) {
    return fn();
  }
  const addRules = rules.map((rule) => {
    const id = dynamicRuleSeq++;
    return {
      id,
      priority: 1,
      action: {
        type: "modifyHeaders",
        requestHeaders: Object.entries(rule.headers || {}).map(([header, value]) => ({
          header,
          operation: "set",
          value: String(value),
        })),
      },
      condition: {
        urlFilter: rule.urlFilter,
        initiatorDomains: [chrome.runtime.id],
        resourceTypes: rule.resourceTypes || ["xmlhttprequest"],
      },
    };
  });
  const ids = addRules.map((r) => r.id);
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({ addRules });
    return await fn();
  } finally {
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: ids }).catch(() => {});
  }
}

export async function getCookieValue(domain, name) {
  const list = await chrome.cookies.getAll({ domain, name }).catch(() => []);
  return list.find((item) => item?.value)?.value || null;
}

export async function dataUriToBlob(dataUri) {
  const res = await fetch(dataUri);
  return res.blob();
}

export async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunk = 32768;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function blobToDataUri(blob) {
  const b64 = await blobToBase64(blob);
  return `data:${blob.type || "image/png"};base64,${b64}`;
}

export async function downloadImageBlob(url, timeoutMs = 15000, stage = "") {
  if (url.startsWith("data:")) return dataUriToBlob(url);
  const res = await fetchWithTimeout(url, { method: "GET", credentials: "omit" }, timeoutMs, stage);
  if (!res.ok) {
    throw new Error(`下载图片失败: HTTP ${res.status}`);
  }
  return res.blob();
}

export function extFromMime(mime = "") {
  const clean = String(mime).split(";")[0].trim().toLowerCase();
  const map = {
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/bmp": "bmp",
    "image/svg+xml": "svg",
    "image/avif": "avif",
  };
  return map[clean] || "jpg";
}

export function imageFilenameFromUrl(url, mime = "") {
  if (!String(url).startsWith("data:")) {
    try {
      const base = decodeURIComponent(new URL(url).pathname.split("/").pop() || "").trim();
      if (/\.(?:jpe?g|png|gif|webp|bmp|avif)$/i.test(base)) return base;
    } catch {
      // Fall back to timestamped filename.
    }
  }
  return `image_${Date.now()}.${extFromMime(mime)}`;
}

function shouldSkipImage(url, skipPatterns = []) {
  if (!url || (!url.startsWith("http://") && !url.startsWith("https://") && !url.startsWith("data:"))) {
    return true;
  }
  if (url.startsWith("data:")) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return skipPatterns.some((pat) => {
      const p = pat.toLowerCase();
      return host === p || host.endsWith(`.${p}`) || url.toLowerCase().includes(p);
    });
  } catch {
    return true;
  }
}

function escapeAttr(val) {
  return String(val).replace(/"/g, "&quot;");
}

function decodeHtmlEntities(val = "") {
  return String(val)
    .replace(/&amp;|&#38;|&#x26;/gi, "&")
    .replace(/&quot;|&#34;|&#x22;/gi, '"')
    .replace(/&#39;|&#x27;|&apos;/gi, "'")
    .replace(/&lt;|&#60;|&#x3c;/gi, "<")
    .replace(/&gt;|&#62;|&#x3e;/gi, ">");
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new Error("LOCAL_SYNC_CANCELLED");
  }
}

async function runConcurrentUploads(targets, uploadFn, { concurrency = 4, onImageProgress, signal, label = "rehostImages" } = {}) {
  const uploadedMap = new Map();
  let nextIndex = 0;
  let completed = 0;
  const workerCount = Math.max(1, Math.min(concurrency, targets.length));

  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < targets.length) {
      throwIfAborted(signal);
      const idx = nextIndex;
      nextIndex += 1;
      const src = targets[idx];
      try {
        const res = await uploadFn(src);
        throwIfAborted(signal);
        if (res?.url) uploadedMap.set(src, res);
      } catch (error) {
        if (error?.message === "LOCAL_SYNC_CANCELLED" || signal?.aborted) {
          throw new Error("LOCAL_SYNC_CANCELLED");
        }
        console.warn(`[dinqor-connector] ${label} failed:`, error?.message || error);
      } finally {
        completed += 1;
        if (!signal?.aborted) onImageProgress?.(completed, targets.length);
      }
    }
  });

  await Promise.all(workers);
  throwIfAborted(signal);
  return uploadedMap;
}

/** Rehosts all <img src="..."> images inside an HTML string. */
export async function rehostHtmlImages(html, uploadFn, { skipPatterns = [], onImageProgress, concurrency = 4, signal } = {}) {
  if (!html) return "";
  const imgRegex = /<img\b([^>]*?)\bsrc=(["'])([^"']+)\2([^>]*)>/gi;
  const matches = [...html.matchAll(imgRegex)];
  const targets = [
    ...new Set(
      matches
        .map((m) => decodeHtmlEntities(m[3]))
        .filter((src) => !shouldSkipImage(src, skipPatterns)),
    ),
  ];
  if (targets.length === 0) return html;

  const uploadedMap = await runConcurrentUploads(targets, uploadFn, {
    concurrency,
    onImageProgress,
    signal,
    label: "rehostHtmlImages",
  });

  return html.replace(imgRegex, (full, before, quote, rawSrc, after) => {
    const item = uploadedMap.get(decodeHtmlEntities(rawSrc));
    if (!item?.url) return full;
    let extraAttrs = "";
    if (item.attrs && typeof item.attrs === "object") {
      extraAttrs = Object.entries(item.attrs)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => ` ${k}="${escapeAttr(v)}"`)
        .join("");
    }
    return `<img${before}src=${quote}${escapeAttr(item.url)}${quote}${after}${extraAttrs}>`;
  });
}

/** Rehosts all ![alt](url) and inline <img src="url"> images inside a Markdown string. */
export async function rehostMarkdownImages(markdown, uploadFn, { skipPatterns = [], onImageProgress, concurrency = 4, signal } = {}) {
  if (!markdown) return "";
  const mdImgRegex = /!\[([^\]]*)\]\((https?:\/\/[^)\s]+|data:image\/[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)/gi;
  const htmlImgRegex = /<img\b[^>]*?\bsrc=["'](https?:\/\/[^"']+|data:image\/[^"']+)["'][^>]*>/gi;

  const urls = new Set();
  for (const m of markdown.matchAll(mdImgRegex)) {
    if (!shouldSkipImage(m[2], skipPatterns)) urls.add(m[2]);
  }
  for (const m of markdown.matchAll(htmlImgRegex)) {
    const decoded = decodeHtmlEntities(m[1]);
    if (!shouldSkipImage(decoded, skipPatterns)) urls.add(decoded);
  }
  const targets = [...urls];
  if (targets.length === 0) return markdown;

  const uploadedMap = await runConcurrentUploads(targets, uploadFn, {
    concurrency,
    onImageProgress,
    signal,
    label: "rehostMarkdownImages",
  });

  let next = markdown.replace(mdImgRegex, (full, alt, src) => {
    const newUrl = uploadedMap.get(src)?.url;
    return newUrl ? `![${alt}](${newUrl})` : full;
  });
  next = next.replace(htmlImgRegex, (full, rawSrc) => {
    const newUrl = uploadedMap.get(decodeHtmlEntities(rawSrc))?.url;
    return newUrl ? full.replace(rawSrc, escapeAttr(newUrl)) : full;
  });
  return next;
}

export async function waitForTabComplete(tabId, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab?.status === "complete") return true;
    } catch {
      return false;
    }
    await delay(350);
  }
  return false;
}

export async function ensureCreatorTab(queryPattern, createUrl, { reuseFilter } = {}) {
  const tabs = await chrome.tabs.query({ url: queryPattern }).catch(() => []);
  const existing = tabs.find((t) => Number.isInteger(t.id) && (!reuseFilter || reuseFilter(t)));
  if (existing) {
    await waitForTabComplete(existing.id, 10000);
    return { tabId: existing.id, created: false };
  }
  const created = await chrome.tabs.create({ url: createUrl, active: false });
  await waitForTabComplete(created.id, 25000);
  await delay(600);
  return { tabId: created.id, created: true };
}

export async function closeTabIfCreated(tabHandle) {
  if (tabHandle?.created && Number.isInteger(tabHandle.tabId)) {
    await chrome.tabs.remove(tabHandle.tabId).catch(() => {});
  }
}

export async function runInTab(tabId, func, args = []) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func,
    args,
  });
  return results?.[0]?.result;
}

// ─── Crypto & Signing Helpers (QCloud COS SHA-1, AWS SigV4 ImageX, CRC32) ───

function bytesToHex(buffer) {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha1Hex(text) {
  return bytesToHex(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text)));
}

export async function sha256Hex(text) {
  return bytesToHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

export async function hmacSha1Hex(keyStr, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(keyStr), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  return bytesToHex(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
}

async function hmacSha256Raw(keyBytes, message) {
  const raw = keyBytes instanceof Uint8Array ? keyBytes : new TextEncoder().encode(keyBytes);
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

export async function signQcloudCos({ method, host, objectKey, credentials }) {
  const keyTime = `${credentials.startTime};${credentials.expiredTime}`;
  const path = `/${String(objectKey).replace(/^\/+/, "")}`;
  const httpString = `${method.toLowerCase()}\n${path}\n\nhost=${encodeURIComponent(host.toLowerCase())}\n`;
  const signKey = await hmacSha1Hex(credentials.secretKey, keyTime);
  const stringToSign = `sha1\n${keyTime}\n${await sha1Hex(httpString)}\n`;
  const signature = await hmacSha1Hex(signKey, stringToSign);
  return [
    "q-sign-algorithm=sha1",
    `q-ak=${credentials.secretId}`,
    `q-sign-time=${keyTime}`,
    `q-key-time=${keyTime}`,
    "q-header-list=host",
    "q-url-param-list=",
    `q-signature=${signature}`,
  ].join("&");
}

let crcTable = null;
export function crc32Hex(uint8) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[i] = c;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < uint8.length; i += 1) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ uint8[i]) & 0xff];
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

export async function signAwsV4({
  method,
  url,
  accessKeyId,
  secretAccessKey,
  securityToken,
  region = "cn-north-1",
  service = "imagex",
  headers = {},
  body = "",
}) {
  const parsed = new URL(url);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = now.toISOString().slice(0, 10).replace(/-/g, "");
  const params = [];
  parsed.searchParams.forEach((v, k) => params.push([k, v]));
  params.sort((a, b) => a[0].localeCompare(b[0]));
  const canonicalQuery = params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");

  const signHeaders = { "x-amz-date": amzDate, ...headers };
  if (securityToken) signHeaders["x-amz-security-token"] = securityToken;
  const sortedHeaderKeys = Object.keys(signHeaders).map((k) => k.toLowerCase()).sort();
  const signedHeadersStr = sortedHeaderKeys.join(";");
  const canonicalHeaders = `${Object.entries(signHeaders)
    .map(([k, v]) => `${k.toLowerCase()}:${String(v).trim()}`)
    .sort()
    .join("\n")}\n`;

  const payloadHash = await sha256Hex(body);
  const canonicalReq = [
    method.toUpperCase(),
    parsed.pathname || "/",
    canonicalQuery,
    canonicalHeaders,
    signedHeadersStr,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonicalReq)].join("\n");
  const kDate = await hmacSha256Raw(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = await hmacSha256Raw(kDate, region);
  const kService = await hmacSha256Raw(kRegion, service);
  const kSigning = await hmacSha256Raw(kService, "aws4_request");
  const signature = bytesToHex(await hmacSha256Raw(kSigning, stringToSign));

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeadersStr}, Signature=${signature}`;
  const outHeaders = { authorization, "x-amz-date": amzDate };
  if (securityToken) outHeaders["x-amz-security-token"] = securityToken;
  return outHeaders;
}
