/** 平台账号下的文章，用于「按平台浏览」；是否由我们同步过去由 postId 表示。 */
export type PlatformArticleSource = "csdn" | "juejin" | "wechat_mp";

export interface PlatformArticleRecord {
  externalId: string;
  title: string;
  url: string | null;
  kind: "draft" | "published";
  /** 微信内容形式与发布状态独立；混合消息仍保留一个平台记录。 */
  articleType?: "news" | "newspic" | "mixed";
  imageCount?: number;
  /** 平台侧状态文案，直接展示。 */
  status: string | null;
  publishedAt: string | null;
  /** 我们平台里对应的文章 id；不是我们同步过去的为 null。 */
  postId: number | null;
}

export interface PlatformArticlePage {
  platform: PlatformArticleSource;
  records: PlatformArticleRecord[];
  cursor: string | null;
  hasMore: boolean;
}

/** 平台侧文章列表能力；实现方负责把内网调用换成真实请求。 */
export interface PlatformArticlePort {
  listArticles(input: {
    userId: number;
    platform: PlatformArticleSource;
    kind: "published" | "draft";
    cursor: string;
    size: number;
  }): Promise<{ records: Omit<PlatformArticleRecord, "postId">[]; cursor: string | null; hasMore: boolean }>;

  /**
   * 删除平台账号下的一篇文章。
   *
   * 这条路不经过同步账本：平台上的文章可能从没经过本站，所以只按平台 id 删。
   * 公众号没有可用的删除接口，由实现方明确拒绝。
   */
  removeArticle(input: {
    userId: number;
    platform: PlatformArticleSource;
    externalId: string;
    kind: "published" | "draft";
  }): Promise<{ platform: PlatformArticleSource; externalId: string }>;
}
