/**
 * 云端投放形态：存草稿只落在平台草稿箱，直接发布会公开可见。
 *
 * <p>各平台支持度不同，不支持的一侧必须由调用方拒绝，而不是悄悄改成另一种形态。</p>
 */
export type PublicationDelivery = "draft" | "published";

export function isPublicationDelivery(value: unknown): value is PublicationDelivery {
  return value === "draft" || value === "published";
}
