import type { VisualIssue, PresentationAsset, PresentationDeck, PresentationRenderer } from "../interfaces/agent-presentation.js";
import { PresentationError } from "../services/agent-presentation-validation.js";

const MAX_RESPONSE_BYTES = 50 * 1024 * 1024;
const REVISION = "b243a950e9f85998705551fb1b77c6459573ff39";
function decode(value: unknown, max: number): Uint8Array {
  if (typeof value !== "string" || value.length > Math.ceil(max / 3) * 4 || value.length % 4 || /[^A-Za-z0-9+/=]/.test(value)) throw new Error("Invalid render asset");
  const raw = atob(value);
  if (!raw.length || raw.length > max) throw new Error("Invalid render size");
  // Uint8Array.from(string, fn) temporarily materializes millions of JS array entries.
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}
async function boundedJson(response: Response, limit: number) {
  if (!response.ok || !response.body) throw new Error();
  const reader = response.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let length = 0, json = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) { await reader.cancel(); throw new Error(); }
      json += decoder.decode(value, { stream: true });
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(json + decoder.decode());
}
/** Only the trusted renderer endpoint receives slide content; redirects never receive its token. */
export class HttpPresentationRendererMapper implements PresentationRenderer {
  constructor(private readonly endpoint: string, private readonly token: string, private readonly transport = fetch.bind(globalThis)) {}

  async compact(asset: PresentationAsset) {
    try {
      const endpoint = new URL("/v1/normalize-image", this.endpoint);
      if (!this.token || endpoint.protocol !== "https:" || endpoint.username || endpoint.password) throw new Error();
      const response = await this.transport(new Request(endpoint, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(45_000),
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        body: JSON.stringify({ contentType: asset.contentType, data: asset.data, compact: true }) }));
      const { width, height, contentType, data } = await boundedJson(response, 12 * 1024 * 1024);
      if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width > 1920 || height > 1920) throw new Error();
      const bytes = decode(data, 8 * 1024 * 1024);
      const signature = contentType === "image/jpeg" ? [255,216,255] : contentType === "image/png" ? [137,80,78,71,13,10,26,10] : null;
      if (!signature || signature.some((v,i) => bytes[i] !== v)) throw new Error();
      return { key: asset.key, contentType, data };
    } catch {
      throw new PresentationError(502, "PPT 素材转换失败");
    }
  }

  private requestDeck(deck: PresentationDeck, assets: PresentationAsset[], mode: "review" | "1" | "0") {
    const url = new URL(this.endpoint);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) throw new Error();
    if (url.username || url.password) throw new Error();
    const renderUrl = new URL("/v1/render", url);
    renderUrl.searchParams.set("previews", mode);
    return this.transport(new Request(renderUrl, { method: "POST", redirect: "manual",
      signal: AbortSignal.timeout(mode === "review" ? 30_000 : 240_000),
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" }, body: JSON.stringify({ ...deck, assets }) }));
  }

  async reviewPages(deck: PresentationDeck, assets: PresentationAsset[]): Promise<string[]> {
    try {
      const result = await boundedJson(await this.requestDeck(deck, assets, "review"), 7 * 1024 * 1024);
      if (result.revision !== REVISION || !Array.isArray(result.previews) || result.previews.length !== deck.slides.length) throw new Error();
      for (const data of result.previews) {
        const bytes = decode(data, 256 * 1024);
        if (bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) throw new Error();
      }
      return result.previews;
    } catch {
      throw new PresentationError(502, "PPT 审稿图生成失败");
    }
  }

  async render(deck: PresentationDeck, assets: PresentationAsset[] = [], options?: { includePreviews?: boolean }) {
    try {
      const includePreviews = options?.includePreviews === true;
      const response = await this.requestDeck(deck, assets, includePreviews ? "1" : "0");
      if (response.status === 422) {
        const detail = await response.json() as { detail?: unknown };
        if (typeof detail.detail === "string" && /^PPT_(TEXT_FIT|SVG_INVALID|ASSET_INVALID):/.test(detail.detail)) {
          throw new PresentationError(422, detail.detail.slice(0, 350));
        }
      }
      const result = await boundedJson(response, MAX_RESPONSE_BYTES);
      if (result.revision !== REVISION || result.quality?.passed !== true || !result.source) throw new Error();
      if (includePreviews && (!Array.isArray(result.previews) || result.previews.length !== deck.slides.length)) throw new Error();
      if (Array.isArray(result.previews) && result.previews.length > 0 && result.previews.length !== deck.slides.length) throw new Error();
      const pptx = decode(result.pptx, 20 * 1024 * 1024);
      if (pptx[0] !== 80 || pptx[1] !== 75) throw new Error();
      const previews = Array.isArray(result.previews) && result.previews.length > 0
        ? result.previews.map((value: unknown) => {
            const png = decode(value, 4 * 1024 * 1024);
            if (png[0] !== 137 || png[1] !== 80 || png[2] !== 78 || png[3] !== 71) throw new Error();
            return png;
          })
        : [];
      const visualIssues: VisualIssue[] = [];
      if (Array.isArray(result.quality.visualIssues)) {
        for (const item of result.quality.visualIssues.slice(0,64)) {
          if (!item || !Number.isInteger(item.page) || !Number.isInteger(item.element)
            || deck.slides[item.page]?.elements?.[item.element]?.type !== "text"
            || !Number.isFinite(item.contrast) || item.contrast < 1 || item.contrast > 21
            || ![null,"#FFFFFF","#101615","#000000"].includes(item.color)) continue;
          const { page, element, contrast, color } = item;
          visualIssues.push({page, element, contrast, color, ...(Number.isInteger(item.fontSize) && item.fontSize >= 18 && item.fontSize <= 24 ? {fontSize:item.fontSize} : {})});
        }
      }
      const source = new TextEncoder().encode(JSON.stringify({ schema: "dinqor.presentation-source.v1", ...result.source,
        quality: { passed: true, visualIssues } }));
      if (source.length > 8 * 1024 * 1024) throw new Error();
      return { pptx, source, previews, visualIssues };
    } catch (error) {
      if (error instanceof PresentationError) throw error;
      throw new PresentationError(502, "PPT_RENDER_FAILED: 渲染器未能生成可用的演示文稿结果");
    }
  }
}
