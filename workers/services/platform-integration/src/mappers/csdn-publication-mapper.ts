import { Marked, Renderer, type Tokens } from "marked";
import type { CsdnArticleInput, CsdnPublicationPort, CsdnPublicationResult } from "../interfaces/csdn-publication-port.js";
import type { PlatformArticlePage, PlatformArticleSummary } from "../interfaces/platform-article-page.js";
import type { PublicationDelivery } from "../interfaces/publication-delivery.js";
import { CsdnProviderError } from "../interfaces/csdn-publication-port.js";
import type { PlatformEnvironment } from "../interfaces/platform-environment.js";
import type { PlatformAccountPort, PlatformAccountProfile } from "../interfaces/platform-account-port.js";
import {
  normalizeHtmlImagesToMarkdown,
  normalizeHtmlLinksToMarkdown,
  stripWechatOnlyBlocks,
} from "./wechat-html-utils.js";

const API_ORIGIN = "https://bizapi.csdn.net";
const SAVE_PATH = "/blog-console-api/v1/postedit/saveArticle";
const IMAGE_PATH = "/resource-api/v1/image/external/storage";
/** Console endpoint behind the article list's delete action. */
const DELETE_PATH = "/blog/phoenix/console/v1/article/del";
/** Console endpoint listing the account's own articles. */
const LIST_PATH = "/blog/phoenix/console/v1/article/list";
const ACCEPT = "application/json, text/plain, */*";
const SAVE_CONTENT_TYPE = "application/json;";
const IMAGE_CONTENT_TYPE = "application/json;charset=UTF-8";
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_IMAGES = 30;
/** Provider code returned once the account's three daily saves are used up. */
const DAILY_QUOTA_CODE = 400300001;

/** Drafts never have a public address; the console editor is the only usable link. */
function csdnDraftEditorUrl(articleId: string): string {
  return `https://mp.csdn.net/mp_blog/creation/editor/${encodeURIComponent(articleId)}`;
}

interface CsdnCredential {
  cookie?: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function safeRemoteUrl(value: string, allowMailto = false): string | null {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.protocol !== "https:" && url.protocol !== "http:"
      && !(allowMailto && url.protocol === "mailto:")) return null;
    if (url.protocol === "mailto:") return url.href;
    const host = url.hostname.toLowerCase();
    const ipv6 = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : "";
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")
      || host.endsWith(".internal")
      || (ipv6 && (ipv6 === "::" || ipv6 === "::1" || /^f[cd]/.test(ipv6)
        || /^fe[89ab]/.test(ipv6) || ipv6.startsWith("::ffff:")))) return null;
    const octets = host.split(".").map(Number);
    if (octets.length === 4 && octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)) {
      const [a, b] = octets;
      if (a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254
        || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168) return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

async function readResponseText(response: Response): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (contentLength && Number(contentLength) > MAX_RESPONSE_BYTES) {
    throw new CsdnProviderError(false, "CSDN 接口响应过大");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new CsdnProviderError(false, "CSDN 接口响应过大");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new CsdnProviderError(false, "CSDN 接口响应格式无效");
  }
}

function parseProviderJson(raw: string): Record<string, unknown> {
  try {
    const lossless = raw.replace(/("(?:article_id|id)"\s*:\s*)(\d{16,})(?=\s*[,}])/g, "$1\"$2\"");
    const value = record(JSON.parse(lossless));
    if (!value) throw new Error("invalid response");
    return value;
  } catch {
    throw new CsdnProviderError(false, "CSDN 接口响应格式无效");
  }
}

function providerFailure(response: Response, root: Record<string, unknown>): CsdnProviderError {
  const code = Number(root.code ?? 0);
  const expired = response.status === 401 || response.status === 403 || code === 401;
  // CSDN meters every save (drafts included) at three per day and answers with its own quota code.
  if (code === DAILY_QUOTA_CODE) {
    return new CsdnProviderError(false, "CSDN 今日保存数量已达上限（每天 3 篇），请明天再试", true);
  }
  // Surface the provider's own reason so a 400 (bad signature/payload) is distinguishable
  // from a connectivity problem. Provider text is data, not a translated API notice.
  const rawDetail = root.message ?? root.msg ?? root.errorMsg ?? root.error;
  const detail = typeof rawDetail === "string" && rawDetail.trim() ? rawDetail.trim().slice(0, 160) : "";
  return new CsdnProviderError(expired,
    expired ? "CSDN 授权已失效"
      : `CSDN 接口暂不可用（HTTP ${response.status}，code ${code || "无"}${detail ? `，${detail}` : ""}）`);
}

function providerCode(root: Record<string, unknown>): number {
  const code = Number(root.code ?? 0);
  return Number.isFinite(code) ? code : 0;
}

function articleId(value: unknown): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return "";
}

function normalizeDescription(summary: string): string {
  return summary.trim().slice(0, 200);
}

/** Console article states; anything unknown keeps its raw code so the UI can still show something. */
const ARTICLE_STATUS: Record<number, { label: string; kind: "draft" | "published" }> = {
  1: { label: "已发布", kind: "published" },
  2: { label: "草稿", kind: "draft" },
  7: { label: "待审核", kind: "draft" },
  16: { label: "待审核", kind: "draft" },
  64: { label: "仅我可见", kind: "published" },
  6: { label: "审核未通过", kind: "draft" },
  9: { label: "审核未通过", kind: "draft" },
  99: { label: "审核未通过", kind: "draft" },
};

/** Providers report either epoch seconds, epoch milliseconds, or an ISO string. */
function timestamp(value: unknown): string | null {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const millis = value < 1e12 ? value * 1000 : value;
    return new Date(millis).toISOString();
  }
  return null;
}

/** The console stamps times as Beijing wall clock, which reads 8h ahead of the real instant. */
const CONSOLE_TIME_SKEW_MS = 8 * 60 * 60 * 1000;

function consoleTime(value: unknown): string | null {
  const iso = timestamp(value);
  return iso ? new Date(Date.parse(iso) - CONSOLE_TIME_SKEW_MS).toISOString() : null;
}

/** CSDN rejects an untagged article, so an empty tag list falls back to the category and then to a generic tag. */
function articleTags(tags: string[], category: string): string {
  const joined = tags.map((tag) => tag.trim()).filter(Boolean).join(",");
  if (joined) return joined;
  return category.trim() || "技术";
}

export class CsdnPublicationMapper implements CsdnPublicationPort, PlatformAccountPort {
  constructor(private readonly env: PlatformEnvironment) {}

  async getCurrentAccount(credential: Record<string, string>): Promise<PlatformAccountProfile> {
    const cookie = credential.cookie;
    if (!cookie || /[\r\n]/.test(cookie)) throw new CsdnProviderError(true, "CSDN 授权已失效");
    // Account reads use the current mp console's signing pair, independently of publishing.
    const apiKey = (this.env.PLATFORM_CSDN_ACCOUNT_API_KEY || this.env.PLATFORM_CSDN_API_KEY)?.trim();
    const secret = this.env.PLATFORM_CSDN_ACCOUNT_API_SECRET || this.env.PLATFORM_CSDN_WEB_CONSOLE_SECRET;
    if (!apiKey || !secret) throw new CsdnProviderError(false, "CSDN 接口签名尚未配置");
    const path = "/blog-console-api/v1/user/info";
    const nonce = crypto.randomUUID();
    // No muser parameter: CSDN must resolve the current account from the saved session.
    const canonical = `GET\n${ACCEPT}\n\n\n\nx-ca-key:${apiKey}\nx-ca-nonce:${nonce}\n${path}`;
    let response: Response;
    let root: Record<string, unknown>;
    try {
      response = await fetch(new URL(path, API_ORIGIN), {
        method: "GET",
        headers: {
          accept: ACCEPT, cookie, origin: "https://mp.csdn.net", referer: "https://mp.csdn.net/",
          "x-ca-key": apiKey, "x-ca-nonce": nonce,
          "x-ca-signature-headers": "x-ca-key,x-ca-nonce",
          "x-ca-stage": "",
          "x-ca-signature": await this.sign(secret, canonical),
        },
        redirect: "manual", signal: AbortSignal.timeout(15_000),
      });
      // An HTML login redirect or authentication challenge must not pass as a profile.
      if (response.status >= 300 && response.status < 400
        && response.headers.get("location")?.startsWith("https://passport.csdn.net/")) {
        await response.body?.cancel();
        throw new CsdnProviderError(true, "CSDN 授权已失效");
      }
      root = parseProviderJson(await readResponseText(response));
    } catch (error) {
      if (error instanceof CsdnProviderError) throw error;
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new CsdnProviderError(false, "CSDN 接口响应超时");
      }
      throw new CsdnProviderError(false, "CSDN 接口暂时无法连接");
    }
    // A forbidden response can also mean a signing error or provider blocking, not expiry.
    if (Number(root.code) === 401) throw new CsdnProviderError(true, "CSDN 授权已失效");
    if (!response.ok || Number(root.code) !== 200) {
      throw new CsdnProviderError(false,
        `CSDN 接口暂不可用（HTTP ${response.status}，code ${Number(root.code) || "无"}）`);
    }
    const data = record(root.data);
    const username = typeof data?.username === "string" ? data.username.trim() : "";
    if (!username || username.length > 200) throw new CsdnProviderError(false, "CSDN 账号信息格式无效");
    return {
      username,
      nickname: typeof data?.nickname === "string" ? data.nickname.slice(0, 200) : null,
      avatarUrl: typeof data?.avatar === "string" && data.avatar.startsWith("https://")
        ? safeRemoteUrl(data.avatar) : null,
    };
  }

  async publish(credential: Record<string, string>, input: CsdnArticleInput): Promise<CsdnPublicationResult> {
    const cookie = (credential as CsdnCredential).cookie;
    if (!cookie || /[\r\n]/.test(cookie)) throw new CsdnProviderError(true, "CSDN 授权已失效");
    const apiKey = this.env.PLATFORM_CSDN_API_KEY?.trim();
    const webConsoleSecret = this.env.PLATFORM_CSDN_WEB_CONSOLE_SECRET;
    if (!apiKey || !webConsoleSecret) throw new CsdnProviderError(false, "CSDN 发布凭证尚未配置");

    const imageSources: string[] = [];
    let parser: Marked;
    const CSDN_UNWRAP_TAGS = new Set(["section", "span"]);
    const CSDN_VOID_TAGS = new Set(["br", "hr"]);
    const CSDN_SAFE_TAGS = new Set([
      "div", "p", "strong", "em", "b", "i", "u", "s", "del", "sup", "sub", "blockquote",
    ]);
    const sanitizeCsdnHtml = (raw: string): string => raw.replace(
      /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(\s[^<>]*)?(\/?)>/g,
      (full, slash: string, rawTag: string) => {
        const tag = rawTag.toLowerCase();
        if (CSDN_UNWRAP_TAGS.has(tag)) return "";
        if (CSDN_VOID_TAGS.has(tag)) return slash ? "" : `<${tag} />`;
        if (CSDN_SAFE_TAGS.has(tag)) return `<${slash}${tag}>`;
        return escapeHtml(full);
      },
    );
    const renderer = new Renderer();
    renderer.html = (token: Tokens.HTML | Tokens.Tag) => sanitizeCsdnHtml(token.text);
    renderer.link = function (this: Renderer, token: Tokens.Link) {
      const body = this.parser.parseInline(token.tokens);
      const href = safeRemoteUrl(token.href, true);
      if (!href) return body;
      const title = token.title ? ` title="${escapeHtml(token.title)}"` : "";
      return `<a href="${escapeHtml(href)}"${title}>${body}</a>`;
    };
    renderer.image = (token: Tokens.Image) => {
      const source = safeRemoteUrl(token.href);
      if (!source) return escapeHtml(token.text);
      if (imageSources.length >= MAX_IMAGES) throw new CsdnProviderError(false, "文章图片数量超过限制");
      imageSources.push(source);
      const title = token.title ? ` title="${escapeHtml(token.title)}"` : "";
      return `<img src="${escapeHtml(source)}" alt="${escapeHtml(token.text)}"${title}>`;
    };
    parser = new Marked({ gfm: true, renderer });
    const converted = parser.parse(
      normalizeHtmlLinksToMarkdown(normalizeHtmlImagesToMarkdown(stripWechatOnlyBlocks(input.content))),
    );
    if (typeof converted !== "string") throw new CsdnProviderError(false, "文章格式无法转换");

    const originalUrl = `https://lyraora.com/blog/${input.postId}`;
    let html = `<p><a href="${originalUrl}" target="_blank" rel="noopener noreferrer">原文链接</a></p>${converted}`;
    const hostedImages: string[] = [];
    for (const source of imageSources) {
      const hosted = await this.uploadImage(cookie, apiKey, webConsoleSecret, String(-input.postId), source);
      const originalAttribute = `src="${escapeHtml(source)}"`;
      const hostedAttribute = `src="${escapeHtml(hosted)}"`;
      html = html.replace(originalAttribute, hostedAttribute);
      hostedImages.push(hosted);
    }

    const coverCandidate = input.coverImage?.trim();
    const coverUrl = coverCandidate ? safeRemoteUrl(coverCandidate) : hostedImages[0] ?? null;
    const coverImages = coverUrl ? [coverUrl] : [];
    const delivery = input.delivery ?? "published";
    const root = await this.saveArticle(cookie, apiKey, webConsoleSecret, {
      title: input.title.trim(),
      description: normalizeDescription(input.summary),
      content: html,
      tags: input.tags,
      category: input.category ?? "",
      coverImages,
    }, delivery);

    const data = root.data;
    if (typeof data === "string" && data === "成功") {
      return { externalId: `accepted:${input.postId}`, url: originalUrl, delivery };
    }
    const payload = record(data);
    const id = articleId(payload?.article_id ?? payload?.id);
    const url = typeof payload?.url === "string" ? payload.url.trim() : "";
    if (delivery === "draft") {
      // 草稿没有公开地址：保存接口回的 url 是公开详情页形状，对草稿是死链，一律指控制台编辑器。
      if (!id) throw new CsdnProviderError(false, "CSDN 存草稿响应缺少文章信息");
      return { externalId: id, url: csdnDraftEditorUrl(id), delivery };
    }
    if (!id || !url || !safeRemoteUrl(url)) throw new CsdnProviderError(false, "CSDN 发布响应缺少文章信息");
    return { externalId: id, url, delivery };
  }

  async remove(credential: Record<string, string>, externalId: string): Promise<void> {
    const cookie = (credential as CsdnCredential).cookie;
    if (!cookie || /[\r\n]/.test(cookie)) throw new CsdnProviderError(true, "CSDN 授权已失效");
    const apiKey = this.env.PLATFORM_CSDN_API_KEY?.trim();
    const secret = this.env.PLATFORM_CSDN_WEB_CONSOLE_SECRET;
    if (!apiKey || !secret) throw new CsdnProviderError(false, "CSDN 发布凭证尚未配置");
    // The console only accepts the numeric article id; a save receipt carries none.
    if (!/^\d{1,20}$/.test(externalId)) {
      throw new CsdnProviderError(false, "这篇文章没有记录到 CSDN 文章编号，无法在平台内删除");
    }
    const nonce = crypto.randomUUID();
    const canonical = `POST\n${ACCEPT}\n\n${SAVE_CONTENT_TYPE}\n\nx-ca-key:${apiKey}\nx-ca-nonce:${nonce}\n${DELETE_PATH}`;
    try {
      // Deep delete is rejected for normal articles, so the shallow form is the supported one.
      await this.post(DELETE_PATH, { articleId: externalId, deep: false }, {
        accept: ACCEPT,
        "content-type": SAVE_CONTENT_TYPE,
        origin: "https://mp.csdn.net",
        referer: "https://mp.csdn.net/",
        "x-ca-key": apiKey,
        "x-ca-nonce": nonce,
        "x-ca-signature-headers": "x-ca-key,x-ca-nonce",
        "x-ca-signature": await this.sign(secret, canonical),
        cookie,
      }, 30_000);
    } catch (error) {
      // An article that is already gone is the state the caller asked for.
      if (error instanceof CsdnProviderError && !error.sessionExpired && error.message.includes("文章不存在")) return;
      throw error;
    }
  }

  async listArticles(
    credential: Record<string, string>,
    page: number,
    pageSize: number,
  ): Promise<PlatformArticlePage> {
    const cookie = (credential as CsdnCredential).cookie;
    if (!cookie || /[\r\n]/.test(cookie)) throw new CsdnProviderError(true, "CSDN 授权已失效");
    const apiKey = this.env.PLATFORM_CSDN_API_KEY?.trim();
    const secret = this.env.PLATFORM_CSDN_WEB_CONSOLE_SECRET;
    if (!apiKey || !secret) throw new CsdnProviderError(false, "CSDN 发布凭证尚未配置");
    const nonce = crypto.randomUUID();
    const query = `page=${page}&pageSize=${pageSize}`;
    // The console signs the request target, so the query string is part of the canonical string.
    const canonical = `GET\n${ACCEPT}\n\n\n\nx-ca-key:${apiKey}\nx-ca-nonce:${nonce}\n${LIST_PATH}?${query}`;
    const root = await this.get(LIST_PATH, query, {
      accept: ACCEPT,
      cookie,
      origin: "https://mp.csdn.net",
      referer: "https://mp.csdn.net/",
      "x-ca-key": apiKey,
      "x-ca-nonce": nonce,
      "x-ca-signature-headers": "x-ca-key,x-ca-nonce",
      "x-ca-signature": await this.sign(secret, canonical),
    });

    const data = root.data;
    const holder = record(data);
    let items: unknown[] = [];
    if (Array.isArray(data)) items = data;
    else {
      for (const key of ["articleList", "list", "records", "items"]) {
        const value = holder?.[key];
        if (Array.isArray(value)) { items = value; break; }
      }
    }
    const records: PlatformArticleSummary[] = [];
    for (const item of items) {
      const row = record(item);
      if (!row) continue;
      const id = articleId(row.articleId ?? row.article_id ?? row.id);
      if (!id) continue;
      const title = typeof row.title === "string" && row.title.trim()
        ? row.title.trim().slice(0, 300) : "（无标题）";
      const rawStatus = Number(row.status ?? 0);
      const mapped = ARTICLE_STATUS[rawStatus];
      const url = typeof row.url === "string" ? safeRemoteUrl(row.url.trim()) : null;
      records.push({
        externalId: id,
        title,
        url,
        kind: mapped?.kind ?? "published",
        status: mapped?.label ?? (rawStatus ? `状态 ${rawStatus}` : null),
        publishedAt: consoleTime(row.postTime ?? row.createTime ?? row.updateTime),
      });
    }
    // The console list omits public URLs, so they are rebuilt from the account's own username.
    const username = records.some((item) => !item.url && item.kind === "published")
      ? await this.accountUsername(credential) : null;
    for (const item of records) {
      if (item.url) continue;
      item.url = item.kind === "draft"
        ? csdnDraftEditorUrl(item.externalId)
        : username
          ? `https://blog.csdn.net/${encodeURIComponent(username)}/article/details/${item.externalId}`
          : null;
    }
    const total = Number(holder?.total ?? 0);
    const hasMore = Number.isFinite(total) && total > 0
      ? page * pageSize < total
      : items.length >= pageSize;
    return { records, cursor: hasMore ? String(page + 1) : null, hasMore };
  }

  /** Listing must not fail just because the profile read does; the link is only an affordance. */
  private async accountUsername(credential: Record<string, string>): Promise<string | null> {
    try {
      return (await this.getCurrentAccount(credential)).username;
    } catch {
      return null;
    }
  }

  private async saveArticle(
    cookie: string,
    apiKey: string,
    secret: string,
    article: { title: string; description: string; content: string; tags: string[]; category: string; coverImages: string[] },
    delivery: PublicationDelivery,
  ): Promise<Record<string, unknown>> {
    const nonce = crypto.randomUUID();
    const body = {
      article_id: "",
      title: article.title,
      description: article.description,
      content: article.content,
      tags: articleTags(article.tags, article.category),
      categories: article.category,
      type: "original",
      // 控制台用 0 表示直接发布，2 表示草稿（与文章列表的 status 取值一致）。
      status: delivery === "draft" ? 2 : 0,
      read_type: "public",
      authorized_status: true,
      original_link: "",
      source: "pc_mdeditor",
      not_auto_saved: 0,
      cover_images: article.coverImages,
      cover_type: 0,
      vote_id: 0,
      resource_id: "",
      is_new: 1,
      sync_git_code: 0,
    };
    const canonical = `POST\n${ACCEPT}\n\n${SAVE_CONTENT_TYPE}\n\nx-ca-key:${apiKey}\nx-ca-nonce:${nonce}\n${SAVE_PATH}`;
    return this.post(SAVE_PATH, body, {
      accept: ACCEPT,
      "content-type": SAVE_CONTENT_TYPE,
      "x-ca-key": apiKey,
      "x-ca-nonce": nonce,
      "x-ca-signature-headers": "x-ca-key,x-ca-nonce",
      "x-ca-signature": await this.sign(secret, canonical),
      cookie,
    }, 30_000);
  }

  private async uploadImage(
    cookie: string,
    apiKey: string,
    secret: string,
    articleIdValue: string,
    imageUrl: string,
  ): Promise<string> {
    const nonce = crypto.randomUUID();
    const timestamp = String(Date.now());
    const body = {
      art_id: articleIdValue,
      imgUrl: imageUrl,
      type: "blog",
      rtype: "article",
      isCrawler: 0,
      nocache: 2,
    };
    const canonical = `POST\n${ACCEPT}\n\n${IMAGE_CONTENT_TYPE}\n\nx-ca-key:${apiKey}\nx-ca-nonce:${nonce}\nx-ca-timestamp:${timestamp}\n${IMAGE_PATH}`;
    const root = await this.post(IMAGE_PATH, body, {
      accept: ACCEPT,
      "content-type": IMAGE_CONTENT_TYPE,
      origin: "https://mp.csdn.net",
      referer: "https://mp.csdn.net/",
      "x-ca-key": apiKey,
      "x-ca-nonce": nonce,
      "x-ca-timestamp": timestamp,
      "x-ca-signature-headers": "x-ca-key,x-ca-nonce,x-ca-timestamp",
      "x-ca-signature": await this.sign(secret, canonical),
      cookie,
    });
    const data = root.data;
    if (typeof data === "string") {
      const url = safeRemoteUrl(data);
      if (url) return url;
    }
    const value = record(data);
    for (const key of ["url", "imgUrl", "imageUrl", "image_url", "src", "link"]) {
      const candidate = value?.[key];
      if (typeof candidate === "string") {
        const url = safeRemoteUrl(candidate);
        if (url) return url;
      }
    }
    throw new CsdnProviderError(false, "CSDN 图片上传返回了无效地址");
  }

  private async get(
    path: string,
    query: string,
    headers: Record<string, string>,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> {
    let response: Response;
    let root: Record<string, unknown>;
    try {
      response = await fetch(new URL(query ? `${path}?${query}` : path, API_ORIGIN), {
        method: "GET",
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      root = parseProviderJson(await readResponseText(response));
    } catch (error) {
      if (error instanceof CsdnProviderError) throw error;
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new CsdnProviderError(false, "CSDN 接口响应超时");
      }
      throw new CsdnProviderError(false, "CSDN 接口暂时无法连接");
    }
    if (!response.ok || providerCode(root) !== 200) throw providerFailure(response, root);
    return root;
  }

  private async post(path: string, body: unknown, headers: Record<string, string>, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    let response: Response;
    let root: Record<string, unknown>;
    try {
      response = await fetch(new URL(path, API_ORIGIN), {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const raw = await readResponseText(response);
      root = parseProviderJson(raw);
    } catch (error) {
      if (error instanceof CsdnProviderError) throw error;
      // Timeouts and connection failures read very differently to an operator than a rejection.
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new CsdnProviderError(false, "CSDN 接口响应超时");
      }
      throw new CsdnProviderError(false, "CSDN 接口暂时无法连接");
    }
    if (!response.ok || providerCode(root) !== 200) throw providerFailure(response, root);
    return root;
  }

  private async sign(secret: string, canonical: string): Promise<string> {
    try {
      const key = await crypto.subtle.importKey(
        "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
      );
      const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical)));
      let binary = "";
      for (const byte of signature) binary += String.fromCharCode(byte);
      return btoa(binary);
    } catch {
      throw new CsdnProviderError(false, "CSDN 请求签名失败");
    }
  }
}
