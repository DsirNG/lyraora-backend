import type { AgentImageMediaPort } from "../interfaces/agent-image-media-port.js";
import type { PresentationAsset, PresentationAssetPort, PresentationAttachmentPort, PresentationDeck } from "../interfaces/agent-presentation.js";
import { PresentationError } from "../services/agent-presentation-validation.js";

const MAX_IMAGE = 8 * 1024 * 1024;
const MAX_TOTAL = 20 * 1024 * 1024;
const MAX_INPUT = 64 * 1024 * 1024;
const COMPACT_AT = 12 * 1024 * 1024;
const oversizedPresentation = () => new PresentationError(413, "PPT 图片超过安全大小限制");
/** Resolve ownership before accessing signed storage URLs. The renderer never accesses the network. */
export class PresentationAssetMapper implements PresentationAssetPort {
  constructor(private readonly attachments: PresentationAttachmentPort, private readonly media: Pick<AgentImageMediaPort, "findOwned">,
    private readonly transport = fetch.bind(globalThis),
    private readonly compact?: (asset: PresentationAsset) => Promise<PresentationAsset>) {}

  async references(userId: number, deck: PresentationDeck) {
    return (await this.resolve(userId, deck)).map(({ key, url, contentType }) => ({ key, url, contentType }));
  }

  private async resolve(userId: number, deck: PresentationDeck) {
    const wanted = new Map<string, { id: number; media: boolean }>();
    for (const slide of deck.slides) for (const element of slide.elements ?? []) if (element.type === "image") {
      const media = element.assetId !== undefined, id = (media ? element.assetId : element.attachmentId)!;
      wanted.set(`${media ? "media" : "attachment"}:${id}`, { id, media });
    }
    if (wanted.size > 200) throw oversizedPresentation();
    const refs = [];
    for (const [key, item] of wanted) {
      const ref = item.media ? await this.media.findOwned(userId, item.id) : (await this.attachments.resolveOwned(userId, [item.id]))[0];
      if (!ref) throw new PresentationError(404, `PPT_IMAGE_NOT_FOUND: ${key} 不存在或不属于当前用户`);
      const url = new URL(ref.url);
      // Storage URLs come from owner-scoped repositories, never model-supplied URLs.
      if (url.protocol !== "https:" || url.username || url.password) throw new PresentationError(400, "PPT 图片存储地址无效");
      if (!/^image\/(png|jpeg|webp|gif)$/.test(ref.contentType)) throw new PresentationError(400, "PPT 图片格式不支持，请使用 PNG、JPEG、WebP、GIF 或页面 SVG 元素");
      refs.push({ key, url: url.href, contentType: ref.contentType, size: ref.size });
    }
    return refs;
  }

  async load(userId: number, deck: PresentationDeck): Promise<PresentationAsset[]> {
    const assets: PresentationAsset[] = [];
    const refs = await this.resolve(userId, deck);
    // Metadata is a hint only. Enforce both limits on streamed bytes, even for missing or inaccurate sizes.
    const estimate = refs.reduce((sum, ref) => sum + (ref.size || 2 * 1024 * 1024), 0);
    let total = 0, input = 0;
    for (const ref of refs) {
      const { key } = ref;
      // workerd only supports manual/follow; non-2xx redirects are rejected below.
      const response = await this.transport(new Request(ref.url, { redirect: "manual", signal: AbortSignal.timeout(30_000) }));
      if (!response.ok || !response.body) throw new PresentationError(502, `PPT_IMAGE_UNAVAILABLE: ${key} 图片尚不可读取`);
      const reader = response.body.getReader(), chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.length; input += value.length;
          if (size > MAX_IMAGE || input > MAX_INPUT || (!this.compact && total + size > MAX_TOTAL)) { await reader.cancel(); throw oversizedPresentation(); }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
      const binary: string[] = [];
      for (const chunk of chunks) for (let offset = 0; offset < chunk.length; offset += 8192) binary.push(String.fromCharCode(...chunk.subarray(offset, offset + 8192)));
      if (!size) throw new PresentationError(502, `PPT_IMAGE_UNAVAILABLE: ${key} 图片为空`);
      let asset = { key, contentType: ref.contentType, data: btoa(binary.join("")) };
      chunks.length = binary.length = 0;
      if (this.compact && size >= 512 * 1024 && Math.max(estimate, input) > COMPACT_AT) {
        const result = await this.compact(asset);
        const bytes = result.data.length / 4 * 3 - (result.data.endsWith("==") ? 2 : result.data.endsWith("=") ? 1 : 0);
        if (bytes < size) { asset = result; size = bytes; }
      }
      total += size;
      if (total > MAX_TOTAL) throw oversizedPresentation();
      assets.push(asset);
    }
    return assets;
  }
}
