export type ExternalPublicationPlatform = "csdn" | "juejin" | "wechat_mp";

/** 云端投放形态：存草稿还是直接公开。 */
export type PublicationDelivery = "draft" | "published";

export class ArticleContentTooLargeError extends Error {
  constructor() {
    super("Article content exceeds the Worker delivery limit");
    this.name = "ArticleContentTooLargeError";
  }
}

export interface BlogSyncResult {
  platform: ExternalPublicationPlatform;
  externalId: string;
  url: string | null;
  /** 实际落成的形态；平台能力不同，可能被服务端拒绝而不是降级。 */
  delivery?: PublicationDelivery;
  /** Per-attempt receipt details (not persisted): cover source, draft action, and inline image upload counts. */
  coverSource?: "post_cover" | "inline_image" | "fallback";
  draftAction?: "updated" | "created";
  inlineImageCount?: number;
  inlineImageUploadedCount?: number;
}

export interface NativePicture { appId?: string; caption: string; assetIds: number[] }

export interface OwnedBlogPost {
  pictureAppId?: string;
  id: number;
  userId: number;
  title: string;
  summary: string;
  status: number;
  contentInline: string | null;
  contentObjectKey: string | null;
  category: string;
  categoryName: string | null;
  coverImage: string | null;
  tags: string[];
}

export interface ContentPublicationRepository {
  pictureAssets(userId: number, urls: string[]): Promise<number[]>;
  findOwnedPost(userId: number, postId: number): Promise<OwnedBlogPost | null>;
  findSucceeded(userId: number, postId: number, platform: ExternalPublicationPlatform): Promise<BlogSyncResult | null>;
  countCsdnPublishedSince(userId: number, startOfDay: string, startOfNextDay: string): Promise<number>;
  claimCsdnCooldown(userId: number, now: string, leaseUntil: string): Promise<boolean>;
  claimAttempt(input: {
    userId: number;
    postId: number;
    platform: ExternalPublicationPlatform;
    attemptToken: string;
    now: string;
    leaseUntil: string;
    /** Allows re-claiming an already SUCCEEDED record for an explicit in-place update. */
    allowSucceeded?: boolean;
  }): Promise<boolean>;
  markSucceeded(input: {
    userId: number;
    postId: number;
    platform: ExternalPublicationPlatform;
    attemptToken: string;
    result: BlogSyncResult;
    publishedAt: string;
  }): Promise<boolean>;
  markFailed(input: {
    userId: number;
    postId: number;
    platform: ExternalPublicationPlatform;
    attemptToken: string;
    errorCode: string;
    errorMessage: string;
    updatedAt: string;
  }): Promise<void>;
  /**
   * Clears a sync record, but only while it still points at the same external article,
   * so a later manual re-sync is never mistaken for the one being removed.
   */
  removeSucceeded(input: {
    userId: number;
    postId: number;
    platform: ExternalPublicationPlatform;
    externalId: string;
  }): Promise<boolean>;
}

export interface ArticleContentReader {
  read(objectKey: string): Promise<string>;
}

export interface PublishingReadinessSnapshot {
  enabled: boolean;
  ready: boolean;
  missingKeys: string[];
}

export interface PlatformConnectionsSnapshot {
  // 平台级业务配置的就绪状态，由 platform-integration 计算；与下面的用户授权状态无关。
  publishing: Record<"csdn" | "juejin" | "wechat_mp", PublishingReadinessSnapshot>;
  csdn: {
    status: string;
    nickname: string | null;
  };
  juejin: {
    status: string;
    nickname: string | null;
  };
  wechat_mp: {
    status: string;
    configured: boolean;
    accountNickname: string | null;
    accountType: "personal" | "verified";
    publishAction: "draft" | "freepublish";
    integrationMode: "publish_only" | "publish_and_reply";
    aiReplyEnabled: boolean;
  };
}

export interface PlatformPublicationPort {
  publish(input: {
    userId: number;
    postId: number;
    platform: ExternalPublicationPlatform;
    juejinCategoryId?: string | null;
    juejinTagIds?: string[] | null;
    /** Earlier external ID to update in place (WeChat draft media_id). */
    existingExternalId?: string | null;
    /** 未指定时按平台原有默认形态投放。 */
    delivery?: PublicationDelivery;
    picture?: NativePicture;
    post: {
      id: number;
      title: string;
      summary: string;
      content: string;
      category: string;
      categoryName: string | null;
      coverImage: string | null;
      tags: string[];
    };
  }): Promise<BlogSyncResult>;
  getPlatformConnections?(userId: number): Promise<PlatformConnectionsSnapshot>;
  /** Platforms without a removal path leave this unset; the ledger then refuses the request. */
  remove?(input: {
    userId: number;
    postId: number;
    platform: ExternalPublicationPlatform;
    externalId: string;
    /** 账本里记的投放形态；草稿与已发布在平台上属于不同命名空间，删除入口也不同。 */
    delivery?: PublicationDelivery;
  }): Promise<void>;
}
