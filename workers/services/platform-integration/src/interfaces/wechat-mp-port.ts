import type { PlatformArticlePage } from "./platform-article-page.js";
import type { PublicationDelivery } from "./publication-delivery.js";

export type WechatMpAccountType = "personal" | "verified";
export type WechatMpIntegrationMode = "publish_only" | "publish_and_reply";
export type WechatMpPublishAction = "draft" | "freepublish";

export interface WechatMpDeveloperCredential {
  authMode: "developer_api";
  appId: string;
  appSecret: string;
  accountNickname?: string;
  accountType: WechatMpAccountType;
  integrationMode: WechatMpIntegrationMode;
  publishAction: WechatMpPublishAction;
  callbackToken?: string;
  encodingAesKey?: string;
  autoReplyText?: string;
  aiReplyEnabled?: "true" | "false";
  aiReplyPrompt?: string;
}

export interface WechatMpArticleInput {
  userId: number;
  postId: number;
  title: string;
  summary: string;
  content: string;
  category: string | null;
  coverImage: string | null;
  tags: string[];
  /** Draft media_id from an earlier successful sync; when present the draft is updated in place. */
  existingDraftMediaId?: string | null;
  /** 未指定时沿用账号配置里的 publishAction。 */
  delivery?: PublicationDelivery;
}

export interface WechatMpPublicationResult {
  platform: "wechat_mp";
  externalId: string;
  url: string | null;
  /** 实际落成的形态：草稿箱还是已群发。 */
  delivery: PublicationDelivery;
  /** Which image became the WeChat cover; "fallback" means a generated placeholder was used. */
  coverSource?: "post_cover" | "inline_image" | "fallback";
  /** Whether an existing draft was overwritten or a new one created. */
  draftAction?: "updated" | "created";
  /** Total inline images detected in article content for this sync attempt. */
  inlineImageCount?: number;
  /** Number of inline images successfully uploaded to WeChat for this sync attempt. */
  inlineImageUploadedCount?: number;
}

export class WechatMpProviderError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly sessionExpired = false,
    readonly outcomeUnknown = false,
  ) {
    super(message);
    this.name = "WechatMpProviderError";
  }
}

export interface PictureReceipt { externalId: string; mediaIds: string[] }
export interface PictureLedger {
  claim(input: PictureDraft): Promise<{claimed: true} | {claimed: false; receipt?: PictureReceipt}>;
  finish(input: PictureDraft, receipt: PictureReceipt | null): Promise<void>;
}

export interface PictureDraft {
  userId: number;
  previewId: string;
  appId: string;
  title: string;
  caption: string;
  assetIds: number[];
}

export interface WechatMpPort {
  createPictureDraft(input: PictureDraft, appSecret: string): Promise<PictureReceipt>;
  verifyPictureDraft(input: PictureDraft, appSecret: string, receipt: PictureReceipt): Promise<boolean>;
  verifyAccessToken(appId: string, appSecret: string): Promise<void>;
  publishArticle(credential: WechatMpDeveloperCredential, input: WechatMpArticleInput): Promise<WechatMpPublicationResult>;
  listDrafts(credential: WechatMpDeveloperCredential, cursor: string, size: number): Promise<PlatformArticlePage>;
  /** Verified accounts only; 48001 surfaces as 403 for personal accounts. */
  listPublished(credential: WechatMpDeveloperCredential, cursor: string, size: number): Promise<PlatformArticlePage>;
}

export interface WechatMpWebhookBinding {
  appId: string;
  userId: number;
  integrationMode: WechatMpIntegrationMode;
}

export interface WechatMpWebhookBindingRepository {
  findByAppId(appId: string): Promise<WechatMpWebhookBinding | null>;
  findByUser?(userId: number): Promise<WechatMpWebhookBinding | null>;
  save(binding: WechatMpWebhookBinding): Promise<void>;
  deleteByUser(userId: number): Promise<void>;
}

export interface WechatMpAiReplyInput {
  userId: number;
  appId: string;
  accountNickname: string;
  msgId: string;
  fromOpenId: string;
  userMessage: string;
  systemPrompt?: string;
}

export interface WechatMpAiReplyPort {
  generateReply(input: WechatMpAiReplyInput): Promise<string | null>;
}
