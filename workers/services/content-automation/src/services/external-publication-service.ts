import { detectPostType, extractImagesFromMarkdown, extractPictureCaption } from "./blog-public-service.js";
import { ArticleContentTooLargeError } from "../interfaces/external-publication.js";
import type {
  BlogSyncResult,
  ContentPublicationRepository,
  ExternalPublicationPlatform,
  ArticleContentReader,
  PlatformPublicationPort,
} from "../interfaces/external-publication.js";
import { PlatformPublicationError } from "../mappers/platform-integration-publication-mapper.js";

export class ExternalPublicationError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
    readonly outcomeUnknown = false,
  ) {
    super(message);
    this.name = "ExternalPublicationError";
  }
}

export class ExternalPublicationService {
  constructor(
    private readonly repository: ContentPublicationRepository,
    private readonly contentReader: ArticleContentReader,
    private readonly platform: PlatformPublicationPort,
    private readonly now: () => Date = () => new Date(),
    private readonly mediaSigner?: {
      signUrl: (url: string) => Promise<string>;
      signContent: (content: string) => Promise<string>;
    },
  ) {}

  async findSucceeded(userId: number, postId: number, platform: ExternalPublicationPlatform): Promise<BlogSyncResult | null> {
    this.validate(userId, postId, platform);
    return this.repository.findSucceeded(userId, postId, platform);
  }

  async getPlatformConnections(userId: number) {
    if (!Number.isSafeInteger(userId) || userId < 1) {
      throw new ExternalPublicationError(400, "站外同步请求参数非法", "INVALID_PUBLICATION_REQUEST");
    }
    if (!this.platform.getPlatformConnections) {
      throw new ExternalPublicationError(503, "发布平台状态服务尚未配置", "PLATFORM_STATUS_UNAVAILABLE");
    }
    try {
      return await this.platform.getPlatformConnections(userId);
    } catch (error) {
      if (error instanceof PlatformPublicationError) {
        throw new ExternalPublicationError(error.status, error.message, "PLATFORM_STATUS_FAILED");
      }
      throw new ExternalPublicationError(503, "查询发布平台连接状态失败", "PLATFORM_STATUS_FAILED");
    }
  }

  async sync(
    userId: number,
    postId: number,
    platform: ExternalPublicationPlatform,
    juejinOptions: {
      categoryId?: string | null;
      tagIds?: string[] | null;
      delivery?: "draft" | "published";
    } = {},
    options: { includeSourceLink?: boolean; force?: boolean; recoveredDraftId?: string; requestedPicture?: { appId: string; title: string; caption: string; assetIds: number[] } } = {},
  ): Promise<BlogSyncResult> {
    this.validate(userId, postId, platform);
    const force = options.force === true;
    if (force && platform === "csdn") {
      // CSDN 的保存接口没有可复用的文章标识，重复同步只会再发一篇。
      throw new ExternalPublicationError(400, "CSDN 重复同步会新增一篇公开文章，暂不支持原地更新", "FORCE_SYNC_UNSUPPORTED");
    }
    const existing = await this.repository.findSucceeded(userId, postId, platform);
    const includeSourceLink = options.includeSourceLink === true && (platform === "csdn" || platform === "juejin");
    if (existing && !force && !includeSourceLink) return existing;
    if (platform === "wechat_mp" && existing?.delivery === "published") {
      throw new ExternalPublicationError(409, "已发布的微信文章不能覆盖为草稿", "WECHAT_ALREADY_PUBLISHED");
    }
    if (force && platform === "juejin") {
      // 掘金只有草稿能原地覆盖；已发布的文章改不回去，硬走草稿接口会拿文章 id 当草稿 id。
      if (juejinOptions.delivery !== "draft") {
        throw new ExternalPublicationError(400, "掘金只有草稿支持原地更新，已发布文章请先在平台侧处理", "FORCE_SYNC_UNSUPPORTED");
      }
      if (existing && existing.delivery !== "draft") {
        throw new ExternalPublicationError(409, "该文章在掘金已发布，不能改写为草稿；请先取消同步再重新存草稿", "FORCE_SYNC_DELIVERY_MISMATCH");
      }
    }

    const post = await this.repository.findOwnedPost(userId, postId);
    if (!post) throw new ExternalPublicationError(404, "文章不存在", "POST_NOT_FOUND");

    if (includeSourceLink && post.status !== 1) {
      throw new ExternalPublicationError(409, "请先在本站公开文章，或取消勾选附加原文链接", "SOURCE_POST_NOT_PUBLIC");
    }
    if (existing && !force) return existing;

    const now = this.now();
    const nowText = now.toISOString();
    if (platform === "csdn") {
      // CSDN resets its daily save budget at Beijing midnight, so a UTC day boundary would
      // hand out a second budget between 16:00 and 24:00 UTC.
      const beijing = new Date(now.getTime() + 8 * 60 * 60_000);
      const startOfDay = new Date(Date.UTC(
        beijing.getUTCFullYear(), beijing.getUTCMonth(), beijing.getUTCDate(),
      ) - 8 * 60 * 60_000).toISOString();
      const startOfNextDay = new Date(Date.parse(startOfDay) + 24 * 60 * 60_000).toISOString();
      // CSDN itself rejects the fourth save of a day, so the local budget must match its real limit.
      if (await this.repository.countCsdnPublishedSince(userId, startOfDay, startOfNextDay) >= 3) {
        throw new ExternalPublicationError(429, "已达到 CSDN 每日同步上限", "CSDN_DAILY_LIMIT");
      }
      const cooldownUntil = new Date(now.getTime() + 30_000).toISOString();
      if (!await this.repository.claimCsdnCooldown(userId, nowText, cooldownUntil)) {
        throw new ExternalPublicationError(429, "CSDN 同步过于频繁，请稍后再试", "CSDN_COOLDOWN");
      }
    }

    const attemptToken = crypto.randomUUID();
    const leaseUntil = new Date(now.getTime() + 2 * 60_000).toISOString();
    const claimed = await this.repository.claimAttempt({
      userId, postId, platform, attemptToken, now: nowText, leaseUntil, allowSucceeded: force,
    });
    if (!claimed) {
      if (!force) {
        const completed = await this.repository.findSucceeded(userId, postId, platform);
        if (completed) return completed;
      }
      throw new ExternalPublicationError(409, "站外发布正在处理中", "PUBLICATION_IN_PROGRESS", true);
    }

    try {
      let content = post.contentInline ?? (post.contentObjectKey
        ? await this.contentReader.read(post.contentObjectKey)
        : null);
      if (content === null) throw new ExternalPublicationError(422, "文章正文不可用", "POST_CONTENT_MISSING", false);
      let picture;
      const requested = options.requestedPicture;
      if (includeSourceLink) {
        const url = `https://www.lyraora.com/blog/${post.id}`;
        if (!content.includes(`(${url})`)) {
          content += `\n\n---\n\n本文首发于 [Lyraora](https://www.lyraora.com/)，欢迎访问本站阅读更多文章。\n\n[阅读原文](${url})`;
        }
      }
      const images = platform === "wechat_mp" ? extractImagesFromMarkdown(content) : [];
      const caption = platform === "wechat_mp" ? extractPictureCaption(content, true) : "";
      if (platform === "wechat_mp" && (post.pictureAppId || requested || detectPostType(content, images, caption) === "picture")) {
        const urls = images.map(url => url.split(/[?#]/)[0]!);
        if (!urls.length || urls.length > 20 || !caption || caption.length > 1000 || post.title.length > 32) {
          throw new ExternalPublicationError(422, "贴图需要 1–20 张图、最多 32 字标题和 1–1000 字文案", "INVALID_PICTURE");
        }
        const assetIds = await this.repository.pictureAssets(userId, urls);
        if (assetIds.some(id => !id) || new Set(assetIds).size !== urls.length) {
          throw new ExternalPublicationError(422, "贴图原图不完整，请使用自己的媒体库原图", "PICTURE_ASSETS_MISSING");
        }
        if (requested && ((post.pictureAppId && post.pictureAppId !== requested.appId)
          || post.title !== requested.title.trim() || caption !== requested.caption.trim()
          || JSON.stringify(assetIds) !== JSON.stringify(requested.assetIds))) {
          throw new ExternalPublicationError(409, "贴图参数与本地文章不一致", "PICTURE_MISMATCH");
        }
        picture = { appId: post.pictureAppId ?? requested?.appId, caption, assetIds };
      }
      let coverImage = post.coverImage;
      if (this.mediaSigner) {
        if (coverImage) {
          try {
            coverImage = await this.mediaSigner.signUrl(coverImage);
          } catch {
            // Keep stored cover URL if signing is unavailable.
          }
        }
        try {
          content = await this.mediaSigner.signContent(content);
        } catch {
          // Keep stored content if signing is unavailable.
        }
      }
      if (options.recoveredDraftId && !picture) {
        throw new ExternalPublicationError(409, "无法匹配贴图记录", "INVALID_RECOVERY");
      }
      const result: BlogSyncResult = options.recoveredDraftId
        ? { platform, externalId: options.recoveredDraftId, delivery: "draft", url: null }
        : await this.platform.publish({
          ...(picture ? { picture } : {}),
          userId, postId, platform,
          ...(platform === "juejin" ? {
            juejinCategoryId: juejinOptions.categoryId,
            juejinTagIds: juejinOptions.tagIds,
          } : {}),
          ...(force && existing ? { existingExternalId: existing.externalId } : {}),
          ...(juejinOptions.delivery ? { delivery: juejinOptions.delivery } : {}),
          post: {
            id: post.id,
            title: post.title,
            summary: post.summary,
            content,
            category: post.category,
            categoryName: post.categoryName,
            coverImage,
            tags: post.tags,
          },
        });
      if (result.platform !== platform || !result.externalId.trim()) {
        throw new ExternalPublicationError(502, "站外同步服务返回了无效结果", "INVALID_PLATFORM_RESULT", true);
      }
      const saved = await this.repository.markSucceeded({
        userId, postId, platform, attemptToken, result, publishedAt: this.now().toISOString(),
      });
      if (!saved) {
        const completed = await this.repository.findSucceeded(userId, postId, platform);
        if (completed) return completed;
        throw new ExternalPublicationError(409, "站外发布记录已被其他请求接管", "PUBLICATION_ATTEMPT_EXPIRED", true);
      }
      return result;
    } catch (error) {
      const typed = error instanceof ExternalPublicationError
        ? error
        : error instanceof ArticleContentTooLargeError
          ? new ExternalPublicationError(413, "文章正文超过 Worker 传输限制", "POST_CONTENT_TOO_LARGE", false)
        : error instanceof PlatformPublicationError
          ? new ExternalPublicationError(error.status, error.message, error.code ?? "PLATFORM_PUBLICATION_FAILED", error.outcomeUnknown)
          : new ExternalPublicationError(503, "站外同步暂时不可用", "PUBLICATION_FAILED", true);
      try {
        if (force && existing) {
          // A failed update must not erase the earlier successful sync record.
          await this.repository.markSucceeded({
            userId, postId, platform, attemptToken, result: existing, publishedAt: this.now().toISOString(),
          });
        } else {
          await this.repository.markFailed({
            userId,
            postId,
            platform,
            attemptToken,
            errorCode: typed.code,
            errorMessage: typed.message,
            updatedAt: this.now().toISOString(),
          });
        }
      } catch {
        // Keep the original failure; an expired lease must not mask the platform error.
      }
      throw typed;
    }
  }

  /**
   * Removes the article this account previously synced, then clears its ledger entry.
   * The ledger entry survives a failed removal so the user can retry.
   */
  async unsync(
    userId: number,
    postId: number,
    platform: ExternalPublicationPlatform,
  ): Promise<{ platform: ExternalPublicationPlatform; externalId: string }> {
    this.validate(userId, postId, platform);
    const existing = await this.repository.findSucceeded(userId, postId, platform);
    if (!existing) {
      throw new ExternalPublicationError(404, "这篇文章还没有同步到该平台", "PUBLICATION_NOT_FOUND", false);
    }
    if (!this.platform.remove) {
      throw new ExternalPublicationError(409,
        "该平台暂不支持在站内删除文章，请到平台后台操作", "PLATFORM_REMOVE_UNSUPPORTED", false);
    }
    try {
      await this.platform.remove({
        userId, postId, platform, externalId: existing.externalId,
        ...(existing.delivery ? { delivery: existing.delivery } : {}),
      });
    } catch (error) {
      if (error instanceof ExternalPublicationError) throw error;
      if (error instanceof PlatformPublicationError) {
        throw new ExternalPublicationError(error.status, error.message,
          error.code ?? "PLATFORM_REMOVE_FAILED", error.outcomeUnknown);
      }
      throw new ExternalPublicationError(503, "站外删除暂时不可用", "PLATFORM_REMOVE_FAILED", true);
    }
    const cleared = await this.repository.removeSucceeded({
      userId, postId, platform, externalId: existing.externalId,
    });
    if (!cleared) {
      throw new ExternalPublicationError(409,
        "站外同步记录已被其他操作更新，请刷新后重试", "PUBLICATION_RECORD_CHANGED", false);
    }
    return { platform, externalId: existing.externalId };
  }

  private validate(userId: number, postId: number, platform: string): asserts platform is ExternalPublicationPlatform {
    if (!Number.isSafeInteger(userId) || userId < 1 || !Number.isSafeInteger(postId) || postId < 1
      || (platform !== "csdn" && platform !== "juejin" && platform !== "wechat_mp")) {
      throw new ExternalPublicationError(400, "站外同步请求参数非法", "INVALID_PUBLICATION_REQUEST");
    }
  }
}
