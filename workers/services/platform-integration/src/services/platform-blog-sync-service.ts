import {
  PlatformBlogSyncError,
  type PlatformBlogSyncPort,
  type SyncableBlogPlatform,
  type SyncDelivery,
} from "../interfaces/platform-blog-sync.js";

export class PlatformBlogSyncService {
  constructor(private readonly publication: PlatformBlogSyncPort) {}

  sync(input: {
    userId: number;
    postId: number;
    platform: SyncableBlogPlatform;
    juejinCategoryId?: string | null;
    juejinTagIds?: string[] | null;
    delivery?: SyncDelivery;
    force?: boolean;
    includeSourceLink?: boolean;
  }) {
    if (!Number.isSafeInteger(input.userId) || input.userId < 1
      || !Number.isSafeInteger(input.postId) || input.postId < 1
      || (input.platform !== "csdn" && input.platform !== "juejin" && input.platform !== "wechat_mp")
      || (input.delivery !== undefined && input.delivery !== "draft" && input.delivery !== "published")
      || (input.includeSourceLink !== undefined && typeof input.includeSourceLink !== "boolean")
      || (input.force !== undefined && typeof input.force !== "boolean")) {
      throw new PlatformBlogSyncError(400, "站外同步请求参数非法");
    }
    if (input.platform === "juejin") {
      if (input.juejinCategoryId !== undefined && input.juejinCategoryId !== null
        && (typeof input.juejinCategoryId !== "string" || input.juejinCategoryId.length > 200)) {
        throw new PlatformBlogSyncError(400, "掘金分类参数非法");
      }
      if (input.juejinTagIds !== undefined && input.juejinTagIds !== null
        && (!Array.isArray(input.juejinTagIds) || input.juejinTagIds.length > 50
          || input.juejinTagIds.some((tag) => typeof tag !== "string" || tag.length > 200))) {
        throw new PlatformBlogSyncError(400, "掘金标签参数非法");
      }
    }
    return this.publication.sync(input);
  }

  unsync(input: { userId: number; postId: number; platform: SyncableBlogPlatform }) {
    if (!Number.isSafeInteger(input.userId) || input.userId < 1
      || !Number.isSafeInteger(input.postId) || input.postId < 1
      || (input.platform !== "csdn" && input.platform !== "juejin" && input.platform !== "wechat_mp")) {
      throw new PlatformBlogSyncError(400, "站外同步请求参数非法");
    }
    return this.publication.unsync(input);
  }
}
