export type SyncableBlogPlatform = "csdn" | "juejin" | "wechat_mp";

/** 投放形态；未指定时由平台自己的默认值决定。 */
export type SyncDelivery = "draft" | "published";

export interface PlatformBlogSyncPort {
  sync(input: {
    userId: number;
    postId: number;
    platform: SyncableBlogPlatform;
    juejinCategoryId?: string | null;
    juejinTagIds?: string[] | null;
    delivery?: SyncDelivery;
    /** 已同步过时原地覆盖，只有草稿形态支持。 */
    force?: boolean;
    includeSourceLink?: boolean;
  }): Promise<{
    platform: SyncableBlogPlatform;
    externalId: string;
    url: string | null;
    delivery?: SyncDelivery;
  }>;
  /** Removes the article a previous sync created and clears its ledger entry. */
  unsync(input: {
    userId: number;
    postId: number;
    platform: SyncableBlogPlatform;
  }): Promise<{ platform: SyncableBlogPlatform; externalId: string }>;
}

export class PlatformBlogSyncError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "PlatformBlogSyncError";
  }
}
