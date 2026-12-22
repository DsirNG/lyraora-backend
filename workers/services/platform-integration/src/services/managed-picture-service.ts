import { PlatformMcpPortError, type PlatformMcpWechatPicturePort } from "../interfaces/platform-mcp-ports.js";
import type { PictureDraftLedger } from "../mappers/d1-picture-draft-mapper.js";
import type { ContentMcpMapper } from "../mappers/content-mcp-mapper.js";
import type { WechatMpService } from "./wechat-mp-service.js";

// Keep the exact v1 MCP fingerprint so historical receipts remain addressable.
export async function pictureFingerprint(userId: number, appId: string, title: string, caption: string, assetIds: number[], previous?: string | null) {
  const payload = JSON.stringify({ v: 1, userId, appId, title, caption, assetIds, ...(previous ? { previous } : {}) });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  const hex = Array.from(new Uint8Array(digest).slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export class ManagedPictureService implements PlatformMcpWechatPicturePort {
  constructor(private wechat: Pick<WechatMpService, "pictureTarget" | "verifyHistoricalPicture">,
    private content: Pick<ContentMcpMapper, "managedPicture">, private ledger: PictureDraftLedger) {}

  async syncPictureDraft(input: Parameters<PlatformMcpWechatPicturePort["syncPictureDraft"]>[0]) {
    const { userId, title, caption, assetIds, force, restoreOnly, previewId } = input;
    const target = await this.wechat.pictureTarget(userId);
    const { appId } = target;
    if (input.appId && input.appId !== appId) throw new PlatformMcpPortError(409, "公众号已变更，请重新确认");
    const fingerprint = await pictureFingerprint(userId, appId, title, caption, assetIds);
    let recoveredDraftId;
    if (restoreOnly || previewId) {
      const key = previewId ?? fingerprint;
      const prior = await this.ledger.lookup(userId, appId, key);
      if (prior && !prior.externalId) throw new PlatformMcpPortError(409, "历史投递结果未知，请先核对公众号草稿箱");
      if (restoreOnly && !prior) throw new PlatformMcpPortError(404, "未找到匹配的历史贴图，未投递");
      if (prior?.externalId) {
        // Legacy Agent previews use random IDs. Check their contents before associating a receipt.
        recoveredDraftId = previewId
          ? await this.wechat.verifyHistoricalPicture({ userId, appId, title, caption, assetIds, previewId }, prior)
          : prior.externalId;
      }
    }
    const result = await this.content.managedPicture({ userId, postId: input.postId, categoryId: input.categoryId, tags: input.tags, appId, title, caption, assetIds, fingerprint, force, recoveredDraftId });
    return { ...target, ...result, articleType: "newspic" as const, imageCount: assetIds.length };
  }
}
