import { fetchWithServiceBinding } from "@dinqor/worker-runtime";
import type { PictureDraft, PictureReceipt } from "../interfaces/wechat-mp-port.js";
import { Marked, Renderer, type Tokens } from "marked";
import { inferOssRegion, signedOssGetHeaders } from "@dinqor/worker-runtime/oss";
import type { PlatformEnvironment } from "../interfaces/platform-environment.js";
import {
  WechatMpProviderError,
  type WechatMpArticleInput,
  type WechatMpDeveloperCredential,
  type WechatMpPort,
  type WechatMpPublicationResult,
} from "../interfaces/wechat-mp-port.js";
import type { PlatformArticlePage, PlatformArticleSummary } from "../interfaces/platform-article-page.js";

function wechatContentType(items: unknown[]): Pick<PlatformArticleSummary, "articleType" | "imageCount"> {
  let articles = 0, pictures = 0, imageCount = 0;
  let complete = true;
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const { article_type, image_info } = item as Record<string, unknown>;
    const list = (image_info as { image_list?: unknown } | null)?.image_list;
    if (article_type === "newspic" || (!article_type && Array.isArray(list) && list.length)) {
      pictures++;
      if (Array.isArray(list) && list.length) imageCount += list.length;
      else complete = false;
    } else if (!article_type || article_type === "news") articles++;
  }
  if (!pictures) return articles ? { articleType: "news" } : {};
  return { articleType: articles ? "mixed" : "newspic", ...(complete ? { imageCount } : {}) };
}

const DEFAULT_WECHAT_ORIGIN = "https://api.weixin.qq.com";
const MAX_JSON_BYTES = 512 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_WECHAT_UPLOADIMG_BYTES = 1 * 1024 * 1024;
const WECHAT_MEDIA_UPLOAD_TIMEOUT_MS = 30_000;
const MAX_INLINE_IMAGES = 15;
const MAX_WECHAT_CONTENT_CHARS = 19_500;
const WECHAT_UPLOADIMG_TYPES = new Set(["image/png", "image/jpeg", "image/jpg"]);
const WECHAT_SUPPORTED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/bmp"]);

const ALLOWED_WECHAT_HTML_TAGS = new Set([
  "section", "div", "p", "span", "strong", "em", "b", "i", "u", "s", "del", "mark",
  "blockquote", "br", "hr", "sup", "sub", "small",
  "h1", "h2", "h3", "h4", "h5", "h6",
  "ul", "ol", "li", "table", "thead", "tbody", "tr", "th", "td", "pre", "code",
]);

const VOID_WECHAT_HTML_TAGS = new Set(["br", "hr"]);

const ALLOWED_WECHAT_CSS_PROPS = new Set([
  "color", "background", "background-color",
  "font-size", "font-weight", "font-style", "font-family",
  "line-height", "letter-spacing", "text-align", "text-decoration", "text-indent",
  "word-break", "white-space",
  "display", "margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
  "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
  "border", "border-top", "border-right", "border-bottom", "border-left",
  "border-color", "border-width", "border-style", "border-radius",
  "width", "max-width", "min-width", "height", "vertical-align",
  "box-sizing", "overflow-x", "list-style", "list-style-type",
  "border-collapse", "opacity",
]);

const ALLOWED_DISPLAY_VALUES = new Set([
  "block", "inline", "inline-block", "flex", "inline-flex", "table", "table-cell", "none",
]);

const UNSAFE_CSS_VALUE_PATTERN = /url\s*\(|expression\s*\(|javascript\s*:|vbscript\s*:|@import|behavior\s*:|-moz-binding|\/\*|\*\/|[<>\\]/i;

function sanitizeCssStyle(rawStyle: string): string {
  const safeDeclarations: string[] = [];
  for (const part of rawStyle.split(";")) {
    const colon = part.indexOf(":");
    if (colon <= 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (!prop || !val || !ALLOWED_WECHAT_CSS_PROPS.has(prop)) continue;
    if (UNSAFE_CSS_VALUE_PATTERN.test(val)) continue;
    if (prop === "display" && !ALLOWED_DISPLAY_VALUES.has(val.toLowerCase())) continue;
    const cleanVal = val.replaceAll('"', "'").replace(/[\r\n]+/g, " ").trim();
    if (cleanVal) safeDeclarations.push(`${prop}:${cleanVal}`);
  }
  return safeDeclarations.join(";");
}

function extractAttr(attrString: string, name: string): string {
  const doubleQuoted = attrString.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, "i"));
  if (doubleQuoted) return doubleQuoted[1];
  const singleQuoted = attrString.match(new RegExp(`\\b${name}\\s*=\\s*'([^']*)'`, "i"));
  if (singleQuoted) return singleQuoted[1];
  return "";
}

/**
 * Allows safe WeChat-compatible inline styling tags & CSS properties while escaping
 * disallowed tags (e.g. script/iframe) and stripping event handlers or unsafe CSS.
 * Safe remote `<img>` tags are resolved through `imageMap` when provided.
 */
export function sanitizeWechatInlineHtml(raw: string, imageMap?: ReadonlyMap<string, string>): string {
  if (!raw) return "";
  return raw.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g, (full, slash: string, rawTag: string, rawAttrs: string) => {
    const tag = rawTag.toLowerCase();
    const isClosing = slash === "/";
    if (tag === "img") {
      if (isClosing) return "";
      const safeSrc = safeRemoteUrl(extractAttr(rawAttrs || "", "src").trim());
      if (!safeSrc) return "";
      const resolvedSrc = imageMap ? (imageMap.get(safeSrc) ?? null) : safeSrc;
      if (!resolvedSrc) return "";
      const alt = extractAttr(rawAttrs || "", "alt").trim();
      const cleanStyle = sanitizeCssStyle(extractAttr(rawAttrs || "", "style"));
      const finalStyle = cleanStyle || "display:block;margin:16px auto;max-width:100%;height:auto;border-radius:10px;";
      return `<img src="${escapeHtml(resolvedSrc)}" alt="${escapeHtml(alt)}" style="${escapeHtml(finalStyle)}" />`;
    }
    if (!ALLOWED_WECHAT_HTML_TAGS.has(tag)) {
      return escapeHtml(full);
    }
    if (isClosing) {
      return VOID_WECHAT_HTML_TAGS.has(tag) ? "" : `</${tag}>`;
    }
    const rawStyle = extractAttr(rawAttrs || "", "style");
    const cleanStyle = rawStyle ? sanitizeCssStyle(rawStyle) : "";
    const styleAttr = cleanStyle ? ` style="${escapeHtml(cleanStyle)}"` : "";
    if (VOID_WECHAT_HTML_TAGS.has(tag)) {
      return `<${tag}${styleAttr} />`;
    }
    return `<${tag}${styleAttr}>`;
  });
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function safeRemoteUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.username || url.password || (url.protocol !== "https:" && url.protocol !== "http:")) return null;
    const host = url.hostname.toLowerCase();
    const ipv6 = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : "";
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")
      || host.endsWith(".internal")
      || (ipv6 && (ipv6 === "::" || ipv6 === "::1" || /^f[cd]/.test(ipv6)
        || /^fe[89ab]/.test(ipv6) || ipv6.startsWith("::ffff:")))) return null;
    const octets = host.split(".").map(Number);
    if (octets.length === 4 && octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)) {
      const [a, b] = octets;
      if (a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254)
        || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.byteLength);
  for (let index = 0; index < 4; index += 1) chunk[4 + index] = type.charCodeAt(index);
  chunk.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(chunk.subarray(4, 8 + data.byteLength)));
  return chunk;
}

/** Generates a clean minimal 360x160 RGB PNG when an article has no cover image, satisfying thumb_media_id. */
function createFallbackCoverPng(): Uint8Array {
  const width = 360;
  const height = 160;
  const rowBytes = 1 + width * 3;
  const raw = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowBytes;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const pixel = rowStart + 1 + x * 3;
      const accent = y >= 148;
      raw[pixel] = accent ? 63 : 24;
      raw[pixel + 1] = accent ? 63 : 24;
      raw[pixel + 2] = accent ? 70 : 27;
    }
  }
  const maxBlock = 65_535;
  const blockCount = Math.ceil(raw.byteLength / maxBlock);
  const zlib = new Uint8Array(2 + raw.byteLength + blockCount * 5 + 4);
  zlib[0] = 0x78;
  zlib[1] = 0x01;
  let readOffset = 0;
  let writeOffset = 2;
  let s1 = 1;
  let s2 = 0;
  for (const byte of raw) {
    s1 = (s1 + byte) % 65_521;
    s2 = (s2 + s1) % 65_521;
  }
  while (readOffset < raw.byteLength) {
    const length = Math.min(maxBlock, raw.byteLength - readOffset);
    const last = readOffset + length >= raw.byteLength ? 1 : 0;
    zlib[writeOffset] = last;
    zlib[writeOffset + 1] = length & 0xff;
    zlib[writeOffset + 2] = (length >>> 8) & 0xff;
    const nlen = (~length) & 0xffff;
    zlib[writeOffset + 3] = nlen & 0xff;
    zlib[writeOffset + 4] = (nlen >>> 8) & 0xff;
    zlib.set(raw.subarray(readOffset, readOffset + length), writeOffset + 5);
    readOffset += length;
    writeOffset += 5 + length;
  }
  const adlerView = new DataView(zlib.buffer, writeOffset, 4);
  adlerView.setUint32(0, ((s2 << 16) | s1) >>> 0);

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = pngChunk("IHDR", ihdr);
  const c2 = pngChunk("IDAT", zlib);
  const c3 = pngChunk("IEND", new Uint8Array(0));
  const output = new Uint8Array(signature.byteLength + c1.byteLength + c2.byteLength + c3.byteLength);
  output.set(signature, 0);
  output.set(c1, signature.byteLength);
  output.set(c2, signature.byteLength + c1.byteLength);
  output.set(c3, signature.byteLength + c1.byteLength + c2.byteLength);
  return output;
}

export function renderWechatMpHtml(markdown: string, imageMap: ReadonlyMap<string, string>): string {
  const renderer = new Renderer();
  const references: Array<{ label: string; href: string }> = [];
  const referenceIndex = new Map<string, number>();
  let sectionIndex = 0;

  const formatWechatLink = (labelHtml: string, rawHref: string): string => {
    const safe = safeRemoteUrl(rawHref);
    if (!safe) return labelHtml;
    try {
      const parsed = new URL(safe);
      if (parsed.hostname === "mp.weixin.qq.com") {
        return `<a href="${escapeHtml(safe)}" style="color:#2563eb;text-decoration:none;">${labelHtml}</a>`;
      }
    } catch { /* Fall through to footnote rendering. */ }
    let idx = referenceIndex.get(safe);
    if (!idx) {
      idx = references.length + 1;
      referenceIndex.set(safe, idx);
      references.push({ label: labelHtml.replace(/<[^>]+>/g, "").trim() || safe, href: safe });
    }
    return `<span style="color:#0f172a;border-bottom:1px dashed #64748b;">${labelHtml}<sup style="color:#64748b;font-size:11px;">[${idx}]</sup></span>`;
  };

  renderer.html = ({ text }: Tokens.HTML | Tokens.Tag) => {
    const withFootnotes = text.replace(
      /<a\b([^>]*)>([\s\S]*?)<\/a>/gi,
      (_full, rawAttrs: string, inner: string) => {
        const href = extractAttr(rawAttrs || "", "href").trim();
        const safeInner = sanitizeWechatInlineHtml(inner, imageMap);
        return formatWechatLink(safeInner, href);
      },
    );
    return sanitizeWechatInlineHtml(withFootnotes, imageMap);
  };
  renderer.heading = function ({ tokens, depth }: Tokens.Heading) {
    const inner = this.parser.parseInline(tokens);
    if (depth === 1) {
      return `<h1 style="margin:24px 0 16px;padding-bottom:10px;border-bottom:1px solid #e2e8f0;font-size:20px;line-height:1.45;font-weight:700;color:#0f172a;letter-spacing:0.3px;">${inner}</h1>`;
    }
    if (depth === 2) {
      sectionIndex += 1;
      const numberedMatch = inner.match(/^\s*(\d{1,2})\s*[|｜、.:：-]\s*(.+)$/);
      const badge = numberedMatch ? numberedMatch[1].padStart(2, "0") : String(sectionIndex).padStart(2, "0");
      const titleHtml = numberedMatch ? numberedMatch[2] : inner;
      return `<section style="margin:28px 0 14px;padding-bottom:8px;border-bottom:1px solid #f1f5f9;"><span style="display:inline-block;margin-right:8px;padding:1px 7px;background:#0f172a;color:#ffffff;border-radius:4px;font-size:12px;font-weight:700;line-height:1.5;vertical-align:middle;letter-spacing:0.5px;">${badge}</span><span style="font-size:17px;line-height:1.5;font-weight:700;color:#0f172a;vertical-align:middle;">${titleHtml}</span></section>`;
    }
    return `<h3 style="margin:20px 0 10px;padding-left:10px;border-left:3px solid #71717a;font-size:15.5px;line-height:1.5;font-weight:600;color:#18181b;">${inner}</h3>`;
  };
  renderer.paragraph = function ({ tokens }: Tokens.Paragraph) {
    return `<p style="margin:0 0 16px;font-size:15px;line-height:1.85;letter-spacing:0.4px;color:#27272a;word-break:break-word;text-align:justify;">${this.parser.parseInline(tokens)}</p>`;
  };
  renderer.strong = function ({ tokens }: Tokens.Strong) {
    return `<strong style="color:#18181b;font-weight:700;">${this.parser.parseInline(tokens)}</strong>`;
  };
  renderer.blockquote = function ({ tokens }: Tokens.Blockquote) {
    return `<blockquote style="margin:20px 0;padding:4px 0 4px 14px;border-left:3px solid #a1a1aa;color:#52525b;font-size:14.5px;line-height:1.85;">${this.parser.parse(tokens)}</blockquote>`;
  };
  renderer.table = function (token: Tokens.Table) {
    const headCells = token.header.map((cell) => {
      const align = cell.align ? `text-align:${cell.align};` : "text-align:left;";
      return `<th style="padding:10px 12px;color:#18181b;font-weight:600;border-bottom:1.5px solid #d4d4d8;${align}">${this.parser.parseInline(cell.tokens)}</th>`;
    }).join("");
    const bodyRows = token.rows.map((row) => {
      const cells = row.map((cell) => {
        const align = cell.align ? `text-align:${cell.align};` : "text-align:left;";
        return `<td style="padding:10px 12px;border-bottom:1px solid #e4e4e7;color:#3f3f46;vertical-align:top;${align}">${this.parser.parseInline(cell.tokens)}</td>`;
      }).join("");
      return `<tr>${cells}</tr>`;
    }).join("");
    return `<section style="margin:20px 0;overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:14px;line-height:1.65;"><thead><tr>${headCells}</tr></thead><tbody>${bodyRows}</tbody></table></section>`;
  };
  renderer.code = ({ text }: Tokens.Code) => {
    const formatted = escapeHtml(text).replaceAll("\t", "  ");
    return `<pre style="margin:18px 0;padding:14px 16px;background:#0f172a;color:#f1f5f9;border-radius:8px;overflow-x:auto;font-size:13px;line-height:1.65;font-family:Menlo,Monaco,Consolas,monospace;white-space:pre;"><code>${formatted}</code></pre>`;
  };
  renderer.codespan = ({ text }: Tokens.Codespan) =>
    `<code style="padding:2px 6px;background:#f1f5f9;color:#0f172a;border-radius:4px;font-size:13px;font-family:Menlo,Monaco,Consolas,monospace;">${escapeHtml(text)}</code>`;
  renderer.list = function (token: Tokens.List) {
    const tag = token.ordered ? "ol" : "ul";
    const items = token.items.map((item) => this.listitem(item)).join("");
    return `<${tag} style="margin:0 0 18px;padding-left:22px;font-size:15px;line-height:1.85;color:#27272a;">${items}</${tag}>`;
  };
  renderer.listitem = function (item: Tokens.ListItem) {
    return `<li style="margin:6px 0;">${this.parser.parse(item.tokens)}</li>`;
  };
  renderer.hr = () => `<p style="margin:26px 0;text-align:center;color:#cbd5e1;font-size:12px;letter-spacing:8px;">• • •</p>`;
  const genericAltPattern = /^(?:ai\s*生成(?:图片|的?图|gif|动图)?|图片(?:素材)?|配图\s*\d*|插图\s*\d*|封面(?:图)?|image|photo|picture|illustration|gif)$/i;
  const disclaimerAltPattern = /(?:概念(?:动图|示意)|非(?:真实)?产品界面|仅供参考|ai\s*辅助)/i;
  renderer.image = ({ href, text }: Tokens.Image) => {
    const safe = safeRemoteUrl(href);
    const wechatUrl = safe ? imageMap.get(safe) : null;
    const trimmedAlt = text?.trim() ?? "";
    const showCaption = Boolean(trimmedAlt)
      && !genericAltPattern.test(trimmedAlt)
      && !disclaimerAltPattern.test(trimmedAlt);
    if (!wechatUrl) return showCaption ? `<p style="margin:10px 0;font-size:13px;color:#64748b;text-align:center;">[${escapeHtml(trimmedAlt)}]</p>` : "";
    const caption = showCaption
      ? `<p style="margin:8px 0 0;font-size:12.5px;color:#64748b;text-align:center;line-height:1.5;">${escapeHtml(trimmedAlt)}</p>`
      : "";
    return `<section style="margin:22px 0;text-align:center;"><img src="${escapeHtml(wechatUrl)}" alt="${escapeHtml(showCaption ? trimmedAlt : "")}" style="display:block;margin:0 auto;max-width:100%;height:auto;border-radius:10px;border:1px solid #e2e8f0;" />${caption}</section>`;
  };
  renderer.link = function ({ href, tokens }: Tokens.Link) {
    return formatWechatLink(this.parser.parseInline(tokens), href);
  };

  const body = String(new Marked({ renderer, gfm: true }).parse(markdown));
  const footnoteMarkerOnly = /^[¹²³⁴⁵⁶⁷⁸⁹⁰\d[\]()]+$/;
  const referencesBlock = references.length > 0
    ? `<section style="margin-top:28px;padding-top:14px;border-top:1px solid #e4e4e7;"><h3 style="margin:0 0 8px;font-size:13px;font-weight:600;color:#71717a;">参考链接</h3>${
      references.map((item, i) => {
        const trimmedLabel = item.label.trim();
        const showLabel = trimmedLabel && trimmedLabel !== item.href && !footnoteMarkerOnly.test(trimmedLabel);
        const text = showLabel ? `${escapeHtml(trimmedLabel)}: ${escapeHtml(item.href)}` : escapeHtml(item.href);
        return `<p style="margin:4px 0;font-size:12px;line-height:1.65;color:#71717a;word-break:break-all;">[${i + 1}] ${text}</p>`;
      }).join("")
    }</section>`
    : "";
  return `<section style="padding:4px 2px;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;font-size:15px;line-height:1.85;letter-spacing:0.4px;color:#27272a;">${body}${referencesBlock}</section>`;
}

function collectMarkdownImages(markdown: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const visit = (tokens: unknown[] | undefined) => {
    if (!tokens || found.length >= MAX_INLINE_IMAGES) return;
    for (const item of tokens) {
      if (!item || typeof item !== "object") continue;
      const token = item as { type?: string; href?: string; text?: string; tokens?: unknown[]; items?: Array<{ tokens?: unknown[] }> };
      if (token.type === "image" && typeof token.href === "string") {
        const safe = safeRemoteUrl(token.href);
        if (safe && !seen.has(safe) && found.length < MAX_INLINE_IMAGES) {
          seen.add(safe);
          found.push(safe);
        }
      } else if (token.type === "html" && typeof token.text === "string") {
        for (const match of token.text.matchAll(/<img\b([^>]*)>/gi)) {
          const safe = safeRemoteUrl(extractAttr(match[1] || "", "src").trim());
          if (safe && !seen.has(safe) && found.length < MAX_INLINE_IMAGES) {
            seen.add(safe);
            found.push(safe);
          }
        }
      }
      visit(token.tokens);
      if (Array.isArray(token.items)) {
        for (const sub of token.items) visit(sub.tokens);
      }
    }
  };
  visit(new Marked({ gfm: true }).lexer(markdown));
  return found;
}

class CoverMaterialRejectedError extends Error {
  constructor(readonly errcode: number) {
    super(`WeChat cover material rejected (${errcode})`);
    this.name = "CoverMaterialRejectedError";
  }
}
const WECHAT_DRAFT_GONE_CODES = new Set([40007, 53404, 53405, 40114]);
const WECHAT_COVER_FALLBACK_CODES = new Set([40005, 40006, 40009, 45001]);

function mapWechatError(errcode: number, outcomeUnknown = false): WechatMpProviderError {
  if (errcode === 40164) {
    return new WechatMpProviderError(409, "微信 API IP 白名单未放行当前服务器出口 IP，请先配置白名单", false, outcomeUnknown);
  }
  if (errcode === 40013) {
    return new WechatMpProviderError(400, "微信公众号 AppID 无效，请核对后重试", true, outcomeUnknown);
  }
  if (errcode === 40125 || errcode === 40001 || errcode === 42001) {
    return new WechatMpProviderError(409, "微信公众号 AppSecret 无效或已重置，请重新填写", true, outcomeUnknown);
  }
  if (errcode === 48001 || errcode === 53504) {
    return new WechatMpProviderError(403, "当前公众号无此微信接口权限，个人订阅号仅支持同步至草稿箱", false, outcomeUnknown);
  }
  if (errcode === 45009) {
    return new WechatMpProviderError(429, "微信接口调用频次超限，请稍后再试", false, outcomeUnknown);
  }
  if (errcode === 45001) {
    return new WechatMpProviderError(413, "图片或封面文件大小超出微信公众号接口限制", false, outcomeUnknown);
  }
  if (errcode === 40005 || errcode === 40006 || errcode === 40009) {
    return new WechatMpProviderError(400, "图片格式或尺寸不符合微信公众号接口要求", false, outcomeUnknown);
  }
  if (errcode === 45003) {
    return new WechatMpProviderError(400, "文章标题超出微信公众号长度限制", false, outcomeUnknown);
  }
  if (errcode === 45004) {
    return new WechatMpProviderError(400, "文章摘要超出微信公众号长度限制", false, outcomeUnknown);
  }
  if (errcode === 45002 || errcode === 45166) {
    return new WechatMpProviderError(413, "文章内容超出微信公众号草稿长度限制", false, outcomeUnknown);
  }
  return new WechatMpProviderError(
    502,
    `微信公众号接口调用失败（错误码 ${errcode}），请检查配置或稍后重试`,
    false,
    outcomeUnknown,
  );
}

export class WechatMpPublicationMapper implements WechatMpPort {
  private readonly fetcher: typeof fetch;

  constructor(
    private readonly env: PlatformEnvironment,
    fetcher: typeof fetch = fetch.bind(globalThis),
  ) {
    this.fetcher = fetcher === fetch ? fetch.bind(globalThis) : fetcher;
  }

  async verifyAccessToken(appId: string, appSecret: string): Promise<void> {
    await this.fetchStableToken(appId, appSecret, false);
  }

  /** Reads the account's draft box, newest first. WeChat has no public link for a draft. */
  async listDrafts(
    credential: WechatMpDeveloperCredential,
    cursor: string,
    size: number,
  ): Promise<PlatformArticlePage> {
    const parsed = Number.parseInt(cursor, 10);
    const start = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
    const token = await this.fetchStableToken(credential.appId, credential.appSecret, false);
    const { origin, proxyToken } = this.resolveOrigin();
    const url = new URL("/cgi-bin/draft/batchget", origin);
    url.searchParams.set("access_token", token);
    const fetcher = this.fetcher;
    let response: Response;
    try {
      response = await fetcher(url.toString(), {
        method: "POST",
        headers: this.proxyHeaders(proxyToken, { "content-type": "application/json; charset=utf-8" }),
        body: JSON.stringify({ offset: start, count: size, no_content: 1 }),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new WechatMpProviderError(503, "读取微信公众号草稿箱请求超时或网络异常");
    }
    const data = await this.readWechatJson(response);
    const errcode = Number(data.errcode ?? 0);
    if (errcode !== 0) throw mapWechatError(errcode, false);

    const items = Array.isArray(data.item) ? data.item : [];
    const records: PlatformArticleSummary[] = [];
    for (const item of items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const row = item as Record<string, unknown>;
      const mediaId = typeof row.media_id === "string" ? row.media_id.trim() : "";
      if (!mediaId) continue;
      const content = row.content && typeof row.content === "object" && !Array.isArray(row.content)
        ? row.content as Record<string, unknown> : null;
      const news = content && Array.isArray(content.news_item) ? content.news_item : [];
      const first = news[0] && typeof news[0] === "object" && !Array.isArray(news[0])
        ? news[0] as Record<string, unknown> : null;
      const rawTitle = first?.title;
      const updateTime = Number(row.update_time ?? 0);
      records.push({
        externalId: mediaId,
        ...wechatContentType(news),
        title: typeof rawTitle === "string" && rawTitle.trim()
          ? rawTitle.trim().slice(0, 300) : "（无标题）",
        url: null,
        kind: "draft",
        status: "草稿箱",
        publishedAt: Number.isFinite(updateTime) && updateTime > 0
          ? new Date(updateTime * 1000).toISOString() : null,
      });
    }
    // 草稿箱按条数分页，一页里可能有多图文条目，用返回条数推进偏移。
    const total = Number(data.total_count ?? 0);
    const nextOffset = start + items.length;
    const hasMore = Number.isFinite(total) && total > 0
      ? nextOffset < total
      : items.length >= size;
    return { records, cursor: hasMore ? String(nextOffset) : null, hasMore };
  }

  /**
   * Reads the account's published articles, newest first.
   *
   * <p>Unlike the draft box these carry a real public URL, so the console can link straight
   * to the article. The endpoint only exists for verified accounts; 48001 surfaces as 403.</p>
   */
  async listPublished(
    credential: WechatMpDeveloperCredential,
    cursor: string,
    size: number,
  ): Promise<PlatformArticlePage> {
    const parsed = Number.parseInt(cursor, 10);
    const start = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
    const token = await this.fetchStableToken(credential.appId, credential.appSecret, false);
    const { origin, proxyToken } = this.resolveOrigin();
    const url = new URL("/cgi-bin/freepublish/batchget", origin);
    url.searchParams.set("access_token", token);
    const fetcher = this.fetcher;
    let response: Response;
    try {
      response = await fetcher(url.toString(), {
        method: "POST",
        headers: this.proxyHeaders(proxyToken, { "content-type": "application/json; charset=utf-8" }),
        body: JSON.stringify({ offset: start, count: size, no_content: 1 }),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new WechatMpProviderError(503, "读取微信公众号已发布列表请求超时或网络异常");
    }
    const data = await this.readWechatJson(response);
    const errcode = Number(data.errcode ?? 0);
    if (errcode !== 0) throw mapWechatError(errcode, false);

    const items = Array.isArray(data.item) ? data.item : [];
    const records: PlatformArticleSummary[] = [];
    for (const item of items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const row = item as Record<string, unknown>;
      const content = row.content && typeof row.content === "object" && !Array.isArray(row.content)
        ? row.content as Record<string, unknown> : null;
      const news = content && Array.isArray(content.news_item) ? content.news_item : [];
      const first = news[0] && typeof news[0] === "object" && !Array.isArray(news[0])
        ? news[0] as Record<string, unknown> : null;
      const articleId = typeof row.article_id === "string" ? row.article_id.trim() : "";
      if (!articleId) continue;
      const rawTitle = first?.title;
      const rawUrl = first?.url;
      const updateTime = Number(row.update_time ?? first?.update_time ?? 0);
      records.push({
        externalId: articleId,
        ...wechatContentType(news),
        title: typeof rawTitle === "string" && rawTitle.trim()
          ? rawTitle.trim().slice(0, 300) : "（无标题）",
        url: typeof rawUrl === "string" && /^https?:\/\//.test(rawUrl) ? rawUrl : null,
        kind: "published",
        status: "已发布",
        publishedAt: Number.isFinite(updateTime) && updateTime > 0
          ? new Date(updateTime * 1000).toISOString() : null,
      });
    }
    const total = Number(data.total_count ?? 0);
    const nextOffset = start + items.length;
    const hasMore = Number.isFinite(total) && total > 0
      ? nextOffset < total
      : items.length >= size;
    return { records, cursor: hasMore ? String(nextOffset) : null, hasMore };
  }

  async publishArticle(
    credential: WechatMpDeveloperCredential,
    input: WechatMpArticleInput,
  ): Promise<WechatMpPublicationResult> {
    let token = await this.fetchStableToken(credential.appId, credential.appSecret, false);
    const refreshAccessToken = async () => {
      token = await this.fetchStableToken(credential.appId, credential.appSecret, true);
      return token;
    };
    const inlineUrls = collectMarkdownImages(input.content);
    const imageMap = new Map<string, string>();
    const downloadedCache = new Map<string, { bytes: Uint8Array; contentType: string; fileName: string }>();
    const uploadedMaterialIds = new Map<string, string>();
    const dedupeKeyFor = (rawUrl: string): string => {
      try {
        return this.stripOssAuthQuery(new URL(rawUrl)).toString();
      } catch {
        return rawUrl;
      }
    };

    // Download inline images concurrently from OSS/origin, then upload sequentially through
    // the WeChat proxy so multi-MB images do not saturate the proxy egress pipe and time out.
    const INLINE_DOWNLOAD_CONCURRENCY = 4;
    const downloadedInline = new Array<{ bytes: Uint8Array; contentType: string; fileName: string } | null>(inlineUrls.length).fill(null);
    let cursor = 0;
    const workerCount = Math.min(INLINE_DOWNLOAD_CONCURRENCY, inlineUrls.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (cursor < inlineUrls.length) {
        const index = cursor++;
        const remoteUrl = inlineUrls[index]!;
        const downloaded = await this.downloadImage(remoteUrl);
        if (!downloaded) {
          console.warn("wechat_mp.inline_image_skipped", { postId: input.postId, reason: "download_or_unsupported_type" });
          continue;
        }
        downloadedInline[index] = downloaded;
        downloadedCache.set(dedupeKeyFor(remoteUrl), downloaded);
      }
    }));

    for (let index = 0; index < inlineUrls.length; index += 1) {
      const remoteUrl = inlineUrls[index]!;
      const downloaded = downloadedInline[index];
      if (!downloaded) continue;
      const uploaded = await this.uploadInlineImage(
        token,
        downloaded.bytes,
        downloaded.contentType,
        downloaded.fileName,
        refreshAccessToken,
        input.postId,
      );
      if (uploaded) {
        imageMap.set(remoteUrl, uploaded.url);
        if (uploaded.mediaId) {
          uploadedMaterialIds.set(dedupeKeyFor(remoteUrl), uploaded.mediaId);
        }
      } else {
        console.warn("wechat_mp.inline_image_skipped", {
          postId: input.postId,
          reason: "upload_failed",
          bytes: downloaded.bytes.byteLength,
          contentType: downloaded.contentType,
        });
      }
    }

    const postCover = input.coverImage ? safeRemoteUrl(input.coverImage) : null;
    const coverCandidate = postCover ?? inlineUrls[0] ?? null;
    const coverDedupeKey = coverCandidate ? dedupeKeyFor(coverCandidate) : null;
    const reusedCoverMediaId = coverDedupeKey ? uploadedMaterialIds.get(coverDedupeKey) ?? null : null;
    const cachedCover = coverDedupeKey ? downloadedCache.get(coverDedupeKey) ?? null : null;
    const downloadedCover = reusedCoverMediaId
      ? null
      : (cachedCover ?? (coverCandidate ? await this.downloadImage(coverCandidate) : null));
    let coverSource: "post_cover" | "inline_image" | "fallback" = !reusedCoverMediaId && !downloadedCover
      ? "fallback"
      : coverCandidate === postCover ? "post_cover" : "inline_image";
    if (coverSource === "fallback") {
      console.warn("wechat_mp.cover_fallback", {
        postId: input.postId,
        hadCoverImage: Boolean(input.coverImage),
        coverUrlAccepted: Boolean(postCover),
      });
    }
    let thumbMediaId: string;
    if (reusedCoverMediaId) {
      thumbMediaId = reusedCoverMediaId;
    } else if (downloadedCover) {
      try {
        thumbMediaId = await this.uploadCoverMaterial(
          token,
          downloadedCover.bytes,
          downloadedCover.contentType,
          downloadedCover.fileName,
          refreshAccessToken,
          true,
        );
      } catch (error) {
        if (error instanceof CoverMaterialRejectedError) {
          coverSource = "fallback";
          console.warn("wechat_mp.cover_rejected_fallback", { postId: input.postId, errcode: error.errcode });
          thumbMediaId = await this.uploadCoverMaterial(
            token,
            createFallbackCoverPng(),
            "image/png",
            "cover.png",
            refreshAccessToken,
            false,
          );
        } else {
          throw error;
        }
      }
    } else {
      thumbMediaId = await this.uploadCoverMaterial(
        token,
        createFallbackCoverPng(),
        "image/png",
        "cover.png",
        refreshAccessToken,
        false,
      );
    }

    const html = renderWechatMpHtml(input.content, imageMap);
    if (html.length > MAX_WECHAT_CONTENT_CHARS) {
      throw new WechatMpProviderError(413, "文章内容超出微信公众号草稿长度限制");
    }

    const title = input.title.trim().slice(0, 64);
    const author = (credential.accountNickname?.trim() || "DinQorAI").slice(0, 16);
    const plainDigest = (input.summary.trim() || input.content.replace(/[#>*_`[\]()!-]/g, " ").replace(/\s+/g, " ").trim()).slice(0, 120);
    const article = { title, author, digest: plainDigest, content: html, thumbMediaId };
    const existingDraft = input.existingDraftMediaId?.trim();
    let draftMediaId: string | null = null;
    if (existingDraft && /^[A-Za-z0-9_-]{1,200}$/.test(existingDraft)) {
      // Update the earlier draft in place; fall back to a new draft only when it no longer exists.
      draftMediaId = await this.updateDraft(token, existingDraft, article);
    }
    const draftAction: "updated" | "created" = draftMediaId ? "updated" : "created";
    if (!draftMediaId) draftMediaId = await this.createDraft(token, article);

    if (credential.accountType === "verified" && credential.publishAction === "freepublish") {
      const publishId = await this.submitFreePublish(token, draftMediaId);
      return {
        platform: "wechat_mp",
        externalId: publishId || draftMediaId,
        url: "https://mp.weixin.qq.com/",
        delivery: "published",
        coverSource,
        draftAction,
        inlineImageCount: inlineUrls.length,
        inlineImageUploadedCount: imageMap.size,
      };
    }

    return {
      platform: "wechat_mp",
      externalId: draftMediaId,
      url: "https://mp.weixin.qq.com/",
      delivery: "draft",
      coverSource,
      draftAction,
      inlineImageCount: inlineUrls.length,
      inlineImageUploadedCount: imageMap.size,
    };
  }

  private resolveOrigin(): { origin: string; proxyToken: string | null } {
    const raw = this.env.WECHAT_MP_API_BASE_URL?.trim();
    if (!raw) return { origin: DEFAULT_WECHAT_ORIGIN, proxyToken: null };
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new WechatMpProviderError(503, "微信代理服务地址配置无效");
    }
    const localHttp = url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
    if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" && !localHttp)) {
      throw new WechatMpProviderError(503, "微信代理服务地址必须使用 HTTPS");
    }
    const origin = url.origin;
    const proxyToken = origin !== DEFAULT_WECHAT_ORIGIN && this.env.WECHAT_MP_PROXY_TOKEN?.trim()
      ? this.env.WECHAT_MP_PROXY_TOKEN.trim()
      : null;
    return { origin, proxyToken };
  }

  private proxyHeaders(proxyToken: string | null, extra: Record<string, string> = {}): Record<string, string> {
    return proxyToken ? { ...extra, "x-wechat-proxy-token": proxyToken } : extra;
  }

  private async fetchStableToken(appId: string, appSecret: string, forceRefresh: boolean): Promise<string> {
    const { origin, proxyToken } = this.resolveOrigin();
    const url = new URL("/cgi-bin/stable_token", origin);
    const fetcher = this.fetcher;
    let response: Response;
    try {
      response = await fetcher(url.toString(), {
        method: "POST",
        headers: this.proxyHeaders(proxyToken, { "content-type": "application/json" }),
        body: JSON.stringify({
          grant_type: "client_credential",
          appid: appId,
          secret: appSecret,
          force_refresh: forceRefresh,
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(12_000),
      });
    } catch (error) {
      console.error("wechat_mp.stable_token_fetch_failed", {
        origin,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      throw new WechatMpProviderError(503, "无法连接微信公众号接口或代理服务器");
    }
    if (response.status === 403 && origin !== DEFAULT_WECHAT_ORIGIN) {
      throw new WechatMpProviderError(502, "阿里云微信代理密钥校验失败，请检查代理配置");
    }
    const data = await this.readWechatJson(response);
    const errcode = Number(data.errcode ?? 0);
    if (errcode !== 0) throw mapWechatError(errcode);
    const accessToken = typeof data.access_token === "string" ? data.access_token.trim() : "";
    if (!accessToken) throw new WechatMpProviderError(502, "微信公众号未返回有效访问令牌");
    return accessToken;
  }

  private stripOssAuthQuery(parsedUrl: URL): URL {
    const clean = new URL(parsedUrl.toString());
    const toDelete: string[] = [];
    clean.searchParams.forEach((_value, key) => {
      const lower = key.toLowerCase();
      if (
        lower.startsWith("x-oss-")
        || lower === "ossaccesskeyid"
        || lower === "expires"
        || lower === "signature"
        || lower === "security-token"
      ) {
        toDelete.push(key);
      }
    });
    for (const key of toDelete) clean.searchParams.delete(key);
    return clean;
  }

  private async ossRequestForUrl(parsedUrl: URL): Promise<{ url: URL; headers: Headers } | null> {
    const accessKeyId = this.env.ALIYUN_OSS_ACCESS_KEY_ID?.trim();
    const accessKeySecret = this.env.ALIYUN_OSS_ACCESS_KEY_SECRET?.trim();
    const rawEndpoint = this.env.ALIYUN_OSS_ENDPOINT?.trim();
    if (!accessKeyId || !accessKeySecret || !rawEndpoint || parsedUrl.protocol !== "https:") return null;
    const endpointHost = rawEndpoint.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
    const host = parsedUrl.hostname.toLowerCase();
    const buckets = [this.env.ALIYUN_OSS_BUCKET?.trim(), this.env.ALIYUN_OSS_LEGACY_BUCKET?.trim()]
      .filter((value): value is string => Boolean(value));
    const matchedBucket = buckets.find((bucket) => host === `${bucket.toLowerCase()}.${endpointHost}`);
    if (!matchedBucket) return null;
    const region = this.env.ALIYUN_OSS_REGION?.trim() || inferOssRegion(rawEndpoint);
    if (!region) return null;
    // Strip expired or conflicting URL query signatures before signing with Authorization header;
    // Aliyun OSS rejects requests carrying both URL query auth and Header auth (400 InvalidArgument).
    const cleanUrl = this.stripOssAuthQuery(parsedUrl);
    const headers = await signedOssGetHeaders(cleanUrl, {
      accessKeyId,
      accessKeySecret,
      region,
    });
    return { url: cleanUrl, headers };
  }

  private async downloadImage(
    remoteUrl: string,
  ): Promise<{ bytes: Uint8Array; contentType: string; fileName: string } | null> {
    const fetcher = this.fetcher;
    try {
      let parsedUrl = new URL(remoteUrl);
      // Resolve public blog media proxy URLs via same-account Content service binding first so
      // Cloudflare Worker-to-same-zone fetch restrictions (522/1042) cannot drop article images.
      if (parsedUrl.pathname.startsWith("/api/public/blog/media/") && this.env.CONTENT_AUTOMATION_SERVICE) {
        const proxyRes = await this.env.CONTENT_AUTOMATION_SERVICE.fetch(
          new Request(parsedUrl.toString(), { method: "GET", redirect: "manual" }),
        );
        const redirectLocation = proxyRes.headers.get("location");
        if (proxyRes.status >= 300 && proxyRes.status < 400 && redirectLocation) {
          await proxyRes.body?.cancel().catch(() => {});
          const target = safeRemoteUrl(redirectLocation);
          if (!target) return null;
          parsedUrl = new URL(target);
        } else if (proxyRes.ok && proxyRes.body) {
          return this.readDownloadedImageResponse(proxyRes, parsedUrl);
        } else {
          await proxyRes.body?.cancel().catch(() => {});
        }
      }
      const ossReq = await this.ossRequestForUrl(parsedUrl);
      const fetchUrl = ossReq ? ossReq.url : parsedUrl;
      const response = await fetcher(fetchUrl.toString(), {
        method: "GET",
        ...(ossReq ? { headers: ossReq.headers } : {}),
        redirect: ossReq ? "manual" : "follow",
        signal: AbortSignal.timeout(15_000),
      });
      return await this.readDownloadedImageResponse(response, parsedUrl);
    } catch {
      return null;
    }
  }

  private async readDownloadedImageResponse(
    response: Response,
    parsedUrl: URL,
  ): Promise<{ bytes: Uint8Array; contentType: string; fileName: string } | null> {
    if (!response.ok || !response.body) return null;
    let contentType = (response.headers.get("content-type") || "").split(";")[0]!.trim().toLowerCase();
    if (contentType === "application/octet-stream" || !contentType) {
      if (/\.png$/i.test(parsedUrl.pathname)) contentType = "image/png";
      else if (/\.jpe?g$/i.test(parsedUrl.pathname)) contentType = "image/jpeg";
      else if (/\.gif$/i.test(parsedUrl.pathname)) contentType = "image/gif";
      else if (/\.bmp$/i.test(parsedUrl.pathname)) contentType = "image/bmp";
    }
    if (!WECHAT_SUPPORTED_IMAGE_TYPES.has(contentType)) {
      await response.body.cancel().catch(() => {});
      return null;
    }
    const declared = response.headers.get("content-length");
    if (declared && Number(declared) > MAX_IMAGE_BYTES) {
      await response.body.cancel().catch(() => {});
      return null;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_IMAGE_BYTES) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    if (total === 0) return null;
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const extMap: Record<string, { ext: string; mime: string }> = {
      "image/png": { ext: "png", mime: "image/png" },
      "image/jpeg": { ext: "jpg", mime: "image/jpeg" },
      "image/jpg": { ext: "jpg", mime: "image/jpeg" },
      "image/gif": { ext: "gif", mime: "image/gif" },
      "image/bmp": { ext: "bmp", mime: "image/bmp" },
    };
    const resolved = extMap[contentType] ?? { ext: "jpg", mime: "image/jpeg" };
    return { bytes, contentType: resolved.mime, fileName: `image.${resolved.ext}` };
  }

  private async uploadInlineImage(
    accessToken: string,
    bytes: Uint8Array,
    contentType: string,
    fileName: string,
    refreshToken: () => Promise<string>,
    postId: number,
  ): Promise<{ url: string; mediaId: string | null } | null> {
    const { origin, proxyToken } = this.resolveOrigin();
    const fetcher = this.fetcher;

    const sendMultipart = async (
      token: string,
      endpointPath: string,
      extraParams: Record<string, string> = {},
    ): Promise<Record<string, unknown>> => {
      const url = new URL(endpointPath, origin);
      url.searchParams.set("access_token", token);
      for (const [k, v] of Object.entries(extraParams)) url.searchParams.set(k, v);
      const form = new FormData();
      const copy = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(copy).set(bytes);
      form.set("media", new Blob([copy], { type: contentType }), fileName);
      const response = await fetcher(url.toString(), {
        method: "POST",
        headers: this.proxyHeaders(proxyToken),
        body: form,
        redirect: "manual",
        signal: AbortSignal.timeout(WECHAT_MEDIA_UPLOAD_TIMEOUT_MS),
      });
      return this.readWechatJson(response);
    };

    const postMultipart = async (
      endpointPath: string,
      extraParams: Record<string, string> = {},
    ): Promise<{ url: string; mediaId: string | null } | null> => {
      try {
        let data = await sendMultipart(accessToken, endpointPath, extraParams);
        const firstCode = Number(data.errcode ?? 0);
        if (firstCode === 40001 || firstCode === 42001) {
          accessToken = await refreshToken();
          data = await sendMultipart(accessToken, endpointPath, extraParams);
        }
        const errcode = Number(data.errcode ?? 0);
        if (errcode !== 0) {
          console.warn("wechat_mp.inline_image_upload_failed", {
            postId,
            endpoint: endpointPath,
            errcode,
            bytes: bytes.byteLength,
            contentType,
          });
          return null;
        }
        const uploadedUrl = typeof data.url === "string" && data.url.trim() ? data.url.trim() : null;
        if (!uploadedUrl) {
          console.warn("wechat_mp.inline_image_upload_failed", {
            postId,
            endpoint: endpointPath,
            reason: "missing_url",
            bytes: bytes.byteLength,
            contentType,
          });
          return null;
        }
        const mediaId = typeof data.media_id === "string" && data.media_id.trim() ? data.media_id.trim() : null;
        return { url: uploadedUrl, mediaId };
      } catch (error) {
        console.warn("wechat_mp.inline_image_upload_failed", {
          postId,
          endpoint: endpointPath,
          errorName: error instanceof Error ? error.name : "UnknownError",
          bytes: bytes.byteLength,
          contentType,
        });
        return null;
      }
    };

    // /cgi-bin/media/uploadimg only accepts jpg/png (<= 1MB) without consuming material quota;
    // skip it directly for > 1MB files or gif/bmp so large images are not uploaded twice before
    // falling back to /cgi-bin/material/add_material (which accepts up to 10MB and returns url + media_id).
    if (WECHAT_UPLOADIMG_TYPES.has(contentType) && bytes.byteLength <= MAX_WECHAT_UPLOADIMG_BYTES) {
      const directResult = await postMultipart("/cgi-bin/media/uploadimg");
      if (directResult) return directResult;
    }
    return postMultipart("/cgi-bin/material/add_material", { type: "image" });
  }

  private async uploadCoverMaterial(
    accessToken: string,
    bytes: Uint8Array,
    contentType: string,
    fileName: string,
    refreshToken: () => Promise<string>,
    allowCoverFallback = false,
  ): Promise<string> {
    const attempt = async (token: string) => {
      const { origin, proxyToken } = this.resolveOrigin();
      const url = new URL("/cgi-bin/material/add_material", origin);
      url.searchParams.set("access_token", token);
      url.searchParams.set("type", "image");
      const form = new FormData();
      const copy = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(copy).set(bytes);
      form.set("media", new Blob([copy], { type: contentType }), fileName);
      const fetcher = this.fetcher;
      const response = await fetcher(url.toString(), {
        method: "POST",
        headers: this.proxyHeaders(proxyToken),
        body: form,
        redirect: "manual",
        signal: AbortSignal.timeout(WECHAT_MEDIA_UPLOAD_TIMEOUT_MS),
      });
      return this.readWechatJson(response);
    };

    let data: Record<string, unknown>;
    try {
      data = await attempt(accessToken);
      const code = Number(data.errcode ?? 0);
      if (code === 40001 || code === 42001) {
        data = await attempt(await refreshToken());
      }
    } catch (error) {
      if (error instanceof WechatMpProviderError) throw error;
      throw new WechatMpProviderError(503, "上传微信公众号封面素材失败");
    }
    const errcode = Number(data.errcode ?? 0);
    if (errcode !== 0) {
      if (allowCoverFallback && WECHAT_COVER_FALLBACK_CODES.has(errcode)) {
        throw new CoverMaterialRejectedError(errcode);
      }
      throw mapWechatError(errcode, false);
    }
    const mediaId = typeof data.media_id === "string" ? data.media_id.trim() : "";
    if (!mediaId) throw new WechatMpProviderError(502, "微信公众号未返回有效封面素材 ID", false, false);
    return mediaId;
  }

  async verifyPictureDraft(input: PictureDraft, appSecret: string, receipt: PictureReceipt): Promise<boolean> {
    const token = await this.fetchStableToken(input.appId, appSecret, false);
    const {origin, proxyToken} = this.resolveOrigin();
    const url = new URL("/cgi-bin/draft/get", origin);
    url.searchParams.set("access_token", token);
    const fetcher = this.fetcher;
    const response = await fetcher(url.toString(), {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(20000),
      headers: this.proxyHeaders(proxyToken, {"content-type":"application/json; charset=utf-8"}),
      body: JSON.stringify({media_id: receipt.externalId}),
    });
    const data = await this.readWechatJson(response);
    const item = Array.isArray(data.news_item) && data.news_item.length === 1 ? data.news_item[0] : null;
    const list = item?.image_info?.image_list;
    return response.ok && !Number(data.errcode ?? 0) && item?.article_type === "newspic" && item.title === input.title
      && typeof item.content === "string" && item.content.replace(/\r\n/g,"\n") === input.caption.replace(/\r\n/g,"\n")
      && Array.isArray(list) && list.length === input.assetIds.length && list.length === receipt.mediaIds.length
      && receipt.mediaIds.every((id, index) => list[index]?.image_media_id === id);
  }

  async createPictureDraft(input: PictureDraft, appSecret: string): Promise<PictureReceipt> {
    const { CONTENT_AUTOMATION_SERVICE: binding, CONTENT_AUTOMATION_SERVICE_URL: origin,
      CONTENT_AUTOMATION_SERVICE_TOKEN: auth } = this.env;
    if (!auth || !origin) throw new WechatMpProviderError(503, "图片服务未配置");
    let token = await this.fetchStableToken(input.appId, appSecret, false);
    const refresh = async () => token = await this.fetchStableToken(input.appId, appSecret, true);
    const image_list = [];
    // Read original bytes by owner and asset ID. Never substitute a cover or skip a page.
    for (const id of input.assetIds) {
      const url = new URL("/internal/content/media/read-owned", origin);
      const image = await (async () => {
        const response = await fetchWithServiceBinding(binding, url, {
          method: "POST", redirect: "manual", signal: AbortSignal.timeout(30000),
          headers: { "content-type": "application/json", "x-dinqor-service-token": auth },
          body: JSON.stringify({ userId: input.userId, id }),
        });
        return this.readDownloadedImageResponse(response, url);
      })().catch(() => { throw new WechatMpProviderError(503, "读取贴图原图失败，请稍后重试"); });
      if (!image) throw new WechatMpProviderError(422, `第 ${image_list.length + 1} 张图片不可用、超过 10 MB 或格式不支持，请重新预览`);
      const image_media_id = await this.uploadCoverMaterial(token, image.bytes, image.contentType, image.fileName, refresh);
      image_list.push({ image_media_id });
    }
    const externalId = await this.addDraft(token, { article_type: "newspic", title: input.title, content: input.caption,
      image_info: { image_list }, need_open_comment: 0, only_fans_can_comment: 0 });
    return { externalId, mediaIds: image_list.map(image => image.image_media_id) };
  }

  private async createDraft(
    accessToken: string,
    article: { title: string; author: string; digest: string; content: string; thumbMediaId: string },
  ): Promise<string> {
    return this.addDraft(accessToken, {
      title: article.title, author: article.author, digest: article.digest, content: article.content,
      thumb_media_id: article.thumbMediaId, need_open_comment: 0, only_fans_can_comment: 0,
    });
  }

  private async addDraft(accessToken: string, article: Record<string, unknown>): Promise<string> {
    const { origin, proxyToken } = this.resolveOrigin();
    const url = new URL("/cgi-bin/draft/add", origin);
    url.searchParams.set("access_token", accessToken);
    const fetcher = this.fetcher;
    let response: Response;
    try {
      response = await fetcher(url.toString(), {
        method: "POST",
        headers: this.proxyHeaders(proxyToken, { "content-type": "application/json; charset=utf-8" }),
        body: JSON.stringify({
          articles: [article],
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new WechatMpProviderError(503, "创建微信公众号草稿请求超时或网络异常", false, true);
    }
    const data = await this.readWechatJson(response, true);
    const errcode = Number(data.errcode ?? 0);
    if (errcode !== 0) throw mapWechatError(errcode, false);
    const mediaId = typeof data.media_id === "string" ? data.media_id.trim() : "";
    if (!mediaId) throw new WechatMpProviderError(502, "微信公众号未返回草稿 ID", false, true);
    return mediaId;
  }

  /**
   * Replaces the first article of an existing draft. Returns null when WeChat reports the
   * draft is gone (deleted or already published) so the caller can create a new one.
   */
  private async updateDraft(
    accessToken: string,
    mediaId: string,
    article: { title: string; author: string; digest: string; content: string; thumbMediaId: string },
  ): Promise<string | null> {
    const { origin, proxyToken } = this.resolveOrigin();
    const url = new URL("/cgi-bin/draft/update", origin);
    url.searchParams.set("access_token", accessToken);
    const fetcher = this.fetcher;
    let response: Response;
    try {
      response = await fetcher(url.toString(), {
        method: "POST",
        headers: this.proxyHeaders(proxyToken, { "content-type": "application/json; charset=utf-8" }),
        body: JSON.stringify({
          media_id: mediaId,
          index: 0,
          articles: {
            title: article.title,
            author: article.author,
            digest: article.digest,
            content: article.content,
            thumb_media_id: article.thumbMediaId,
            need_open_comment: 0,
            only_fans_can_comment: 0,
          },
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new WechatMpProviderError(503, "更新微信公众号草稿请求超时或网络异常", false, true);
    }
    const data = await this.readWechatJson(response, true);
    const errcode = Number(data.errcode ?? 0);
    if (errcode === 0) return mediaId;
    if (WECHAT_DRAFT_GONE_CODES.has(errcode)) return null;
    throw mapWechatError(errcode, false);
  }

  private async submitFreePublish(accessToken: string, draftMediaId: string): Promise<string | null> {
    const { origin, proxyToken } = this.resolveOrigin();
    const url = new URL("/cgi-bin/freepublish/submit", origin);
    url.searchParams.set("access_token", accessToken);
    const fetcher = this.fetcher;
    let response: Response;
    try {
      response = await fetcher(url.toString(), {
        method: "POST",
        headers: this.proxyHeaders(proxyToken, { "content-type": "application/json; charset=utf-8" }),
        body: JSON.stringify({ media_id: draftMediaId }),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new WechatMpProviderError(503, "提交微信公众号正式发表请求失败，但草稿已创建", false, true);
    }
    const data = await this.readWechatJson(response, true);
    const errcode = Number(data.errcode ?? 0);
    if (errcode !== 0) throw mapWechatError(errcode, true);
    return typeof data.publish_id === "string" || typeof data.publish_id === "number"
      ? String(data.publish_id)
      : null;
  }

  private async readWechatJson(response: Response, outcomeUnknown = false): Promise<Record<string, unknown>> {
    const declared = response.headers.get("content-length");
    if (declared && Number(declared) > MAX_JSON_BYTES) {
      throw new WechatMpProviderError(502, "微信公众号接口响应过大", false, outcomeUnknown);
    }
    if (!response.body) throw new WechatMpProviderError(502, "微信公众号接口响应为空", false, outcomeUnknown);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_JSON_BYTES) {
          await reader.cancel();
          throw new WechatMpProviderError(502, "微信公众号接口响应过大", false, outcomeUnknown);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid json");
      return parsed as Record<string, unknown>;
    } catch {
      throw new WechatMpProviderError(502, "微信公众号接口响应格式无效", false, outcomeUnknown);
    }
  }
}
