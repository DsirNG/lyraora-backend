import type { BlogManagementRepository } from "../interfaces/blog-management-repository.js";
import type {
  PlatformArticlePage,
  PlatformArticlePort,
  PlatformArticleSource,
} from "../interfaces/platform-article.js";
import { PlatformPublicationError } from "../mappers/platform-integration-publication-mapper.js";

const MAX_PAGE_SIZE = 50;

/** 把平台账号下的文章列出来，并标出哪些是我们平台同步过去的。 */
export class PlatformArticleService {
  constructor(
    private readonly repository: BlogManagementRepository,
    private readonly platform: PlatformArticlePort,
  ) {}

  async list(
    userId: number,
    platform: PlatformArticleSource,
    kind: "published" | "draft",
    cursor: string,
    size: number,
  ): Promise<PlatformArticlePage> {
    const pageSize = Number.isSafeInteger(size) && size > 0 ? Math.min(size, MAX_PAGE_SIZE) : 20;
    const [page, synced] = await Promise.all([
      this.platform.listArticles({ userId, platform, kind, cursor, size: pageSize }),
      this.repository.syncedExternalIds(userId, platform),
    ]);
    return {
      platform,
      records: page.records.map((record) => ({
        ...record,
        postId: synced.get(record.externalId) ?? null,
      })),
      cursor: page.cursor,
      hasMore: page.hasMore,
    };
  }

  /** 删除平台账号下的一篇文章；不碰同步账本，因为这篇文章可能从没经过本站。 */
  async remove(
    userId: number,
    platform: PlatformArticleSource,
    input: { externalId: string; kind: "published" | "draft" },
  ): Promise<{ platform: PlatformArticleSource; externalId: string }> {
    const externalId = typeof input.externalId === "string" ? input.externalId.trim() : "";
    if (!Number.isSafeInteger(userId) || userId < 1
      || !externalId || externalId.length > 200
      || (input.kind !== "published" && input.kind !== "draft")) {
      throw new PlatformPublicationError(400, "站外文章删除参数非法");
    }
    if (platform === "wechat_mp") {
      // 公众号没有可用的删除接口，站内不提供删除。
      throw new PlatformPublicationError(400, "当前公众号不支持站内删除文章");
    }
    return this.platform.removeArticle({ userId, platform, externalId, kind: input.kind });
  }
}
