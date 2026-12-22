import type { D1Binding } from "@dinqor/worker-runtime";
import type { PictureDraft, PictureReceipt, PictureLedger } from "../interfaces/wechat-mp-port.js";

export class PictureDraftLedger implements PictureLedger {
  constructor(private db: D1Binding) {}
  async lookup(userId: number, appId: string, previewId: string) {
    const row = await this.db.prepare(`SELECT media_id AS externalId, image_ids AS imageIds FROM wechat_picture_draft
      WHERE user_id=? AND app_id=? AND preview_id=?`).bind(userId, appId, previewId).first<{externalId: string | null; imageIds: string | null}>();
    if (!row) return null;
    return row.externalId && row.imageIds ? { externalId: row.externalId, mediaIds: JSON.parse(row.imageIds) as string[] }
      : { externalId: null };
  }
  async claim({userId, previewId, appId}: PictureDraft) {
    const row = await this.db.prepare(`INSERT INTO wechat_picture_draft(user_id,preview_id,app_id)
      VALUES (?,?,?) ON CONFLICT DO NOTHING RETURNING preview_id`).bind(userId,previewId,appId).first();
    if (row) return { claimed: true } as const;
    const prior = await this.db.prepare(`SELECT media_id,image_ids FROM wechat_picture_draft
      WHERE user_id=? AND preview_id=? AND app_id=?`).bind(userId,previewId,appId).first<{media_id:string|null;image_ids:string|null}>();
    const receipt = prior?.media_id && prior.image_ids
      ? { externalId: prior.media_id, mediaIds: JSON.parse(prior.image_ids) as string[] } : undefined;
    return { claimed: false, receipt } as const;
  }
  async finish({userId,previewId,appId}: PictureDraft, receipt: PictureReceipt | null) {
    const sql = receipt ? "UPDATE wechat_picture_draft SET media_id=?,image_ids=?" : "DELETE FROM wechat_picture_draft";
    const row = await this.db.prepare(`${sql} WHERE user_id=? AND preview_id=? AND app_id=? AND media_id IS NULL RETURNING preview_id`)
      .bind(...(receipt ? [receipt.externalId, JSON.stringify(receipt.mediaIds)] : []),userId,previewId,appId).first();
    if (!row) throw new Error("Picture draft claim lost");
  }
}
