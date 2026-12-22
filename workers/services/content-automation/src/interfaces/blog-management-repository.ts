import type { BlogPostRecord } from "./blog-public.js";

/** 一次成功的站外同步，用于在文章列表里标明产物与跳转地址。 */
export interface ManagedPlatformSync {
  platform: "csdn" | "juejin" | "wechat_mp";
  externalId: string;
  url: string | null;
  /** 我们同步时创建的产物形态；平台侧后续可能被改动，这里只代表同步当时的结果。 */
  kind: "draft" | "published" | null;
}

export interface ManagedBlogPost extends Omit<BlogPostRecord, "csdnSynced" | "juejinSynced"> {
  csdnSynced: boolean;
  juejinSynced: boolean;
  wechatMpSynced?: boolean;
  wechatMpStatus?: string | null;
  nativePicture?: number;
  platformSync?: ManagedPlatformSync[];
  contentObjectKey: string | null;
  bodyVersion: string;
  previousBodyInline?: string | null;
  previousBodyKey?: string | null;
  publishedAt: string | null;
}

export interface BlogManagementPage {
  records: ManagedBlogPost[];
  total: number;
  current: number;
  size: number;
  pages: number;
  hasMore: boolean;
}

export interface BlogPublishRhythm {
  weekStart: string;
  dailyAverage: number;
  days: Array<{ date: string; count: number }>;
}

export interface BlogManagementStats {
  totalArticles: number;
  drafts: number;
  published: number;
  trashed: number;
  recentViews: number;
  recentPublished: number;
  averageViews: number;
  dailyViews: Array<{ date: string; views: number }>;
}

export interface BodyChange {
  expected: string;
  next: string;
  keepPrevious: boolean;
}

/** 把站外已存在的产物（草稿或已发表）回填关联到本站文章，不触发任何站外同步。 */
export interface PlatformSyncLink {
  platform: "csdn" | "juejin" | "wechat_mp";
  externalId: string;
  url: string | null;
  delivery: "draft" | "published";
}

export interface BlogManagementRepository {
  saveWechatLink(userId: number, postId: number, externalId: string, url: string): Promise<boolean>;
  categoryExists(categoryId: string): Promise<boolean>;
  findById(postId: number): Promise<ManagedBlogPost | null>;
  findMine(userId: number, postId: number): Promise<ManagedBlogPost | null>;
  listMine(userId: number, status: number | null, search: string, page: number, size: number): Promise<BlogManagementPage>;
  update(userId: number, postId: number, patch: Record<string, string | number | null>, tags?: string[],
    bodyChange?: BodyChange): Promise<boolean>;
  updateStatus(userId: number, postId: number, status: number, publishedAt: string | null): Promise<boolean>;
  moveToTrash(userId: number, postId: number): Promise<boolean>;
  permanentlyDelete(userId: number, postId: number): Promise<boolean>;
  publishedPostId(userId: number, requestId: string): Promise<number | null>;
  publishRhythm(userId: number, today: string): Promise<BlogPublishRhythm>;
  manageStats(userId: number, today: string): Promise<BlogManagementStats>;
  /** 平台文章标识 → 我们平台的文章 id，用于在平台列表里标出「本站同步」。 */
  syncedExternalIds(userId: number, platform: "csdn" | "juejin" | "wechat_mp"): Promise<Map<string, number>>;
  /** 写入一条 SUCCEEDED 同步记录，使已同步标记与跳转地址指向站外已有产物。 */
  linkPlatformSync(userId: number, postId: number, link: PlatformSyncLink, now: string): Promise<boolean>;
}
