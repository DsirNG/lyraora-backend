/** 平台侧文章的一行摘要，供「按平台浏览」列表使用。 */
export interface PlatformArticleSummary {
  externalId: string;
  title: string;
  url: string | null;
  /** 平台侧的产物形态；同一篇在草稿箱与已发布里可能各有一条。 */
  kind: "draft" | "published";
  /** 微信内容形式与发布状态独立；混合消息仍保留一个平台记录。 */
  articleType?: "news" | "newspic" | "mixed";
  imageCount?: number;
  /** 平台原始状态文案，仅用于展示，不参与判断。 */
  status: string | null;
  publishedAt: string | null;
}

export interface PlatformArticlePage {
  records: PlatformArticleSummary[];
  /** 下一页游标；为空表示没有更多。 */
  cursor: string | null;
  hasMore: boolean;
}
