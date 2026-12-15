import type { PlatformArticlePage } from "./platform-article-page.js";
import type { PublicationDelivery } from "./publication-delivery.js";

export interface CsdnArticleInput {
  userId: number;
  postId: number;
  title: string;
  summary: string;
  content: string;
  category: string | null;
  coverImage: string | null;
  tags: string[];
  /** 未指定时沿用平台默认行为：直接发布。 */
  delivery?: PublicationDelivery;
}

export interface CsdnPublicationResult {
  externalId: string;
  url: string;
  /** 实际落成的形态；平台不支持草稿时这里会与请求不同。 */
  delivery: PublicationDelivery;
}

export interface CsdnPublicationPort {
  publish(credential: Record<string, string>, input: CsdnArticleInput): Promise<CsdnPublicationResult>;
  /** Removes an article this platform created; an already-absent article is not an error. */
  remove(credential: Record<string, string>, externalId: string): Promise<void>;
  /** Lists the account's own articles so the console can browse them without leaving this site. */
  listArticles(credential: Record<string, string>, page: number, pageSize: number): Promise<PlatformArticlePage>;
}

export class CsdnProviderError extends Error {
  constructor(
    readonly sessionExpired: boolean,
    message = "CSDN 发布服务暂不可用",
    /** The account used up its daily save budget; retrying today cannot succeed. */
    readonly quotaExceeded = false,
  ) {
    super(message);
    this.name = "CsdnProviderError";
  }
}
