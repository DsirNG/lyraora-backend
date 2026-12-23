export interface PlatformMcpBlogPort {
  categories(userId: number): Promise<unknown>;
  list(userId: number, page: number, size: number, search: string): Promise<unknown>;
  get(userId: number, postId: number): Promise<unknown>;
  create(input: {
    userId: number; idempotencyKey: string; title: string; content: string; summary: string | null;
    categoryId: string; coverImage?: string | null; tags: string[] | null; publish: boolean;
  }): Promise<unknown>;
  update(userId: number, postId: number, input: Record<string, unknown>): Promise<unknown>;
  /** Backfill the sync record for a product that already exists on the platform; sends nothing externally. */
  linkPlatformSync(userId: number, postId: number, input: {
    platform: "csdn" | "juejin" | "wechat_mp";
    externalId: string;
    url: string | null;
    delivery: "draft" | "published";
  }): Promise<unknown>;
  delete(userId: number, postId: number): Promise<void>;
}

export interface PlatformMcpPublicationPort {
  sync(input: {
    userId: number; postId: number; platform: "csdn" | "juejin" | "wechat_mp";
    categoryId?: string | null; tagIds?: string[] | null; force?: boolean; includeSourceLink?: boolean;
    delivery?: "draft" | "published";
  }): Promise<{ platform: "csdn" | "juejin" | "wechat_mp"; externalId: string; url: string | null; delivery?: "draft" | "published" }>;
}

export interface PlatformMcpBillingPort {
  flatPoints(bizType: "csdn-publish" | "juejin-publish"): Promise<number>;
  charge(input: { userId: number; bizType: string; bizKey: string; bizRef: string; points: number; remark: string }): Promise<void>;
}

export interface PlatformMcpWorkspacePort {
  listConversations(input: { userId: number; page: number; size: number; search: string; projectId?: number }): Promise<unknown>;
  getConversation(input: { userId: number; conversationId: number; limit?: number; offset?: number; includeTraces?: boolean }): Promise<unknown>;
  listProjects(input: { userId: number; page: number }): Promise<unknown>;
  createProject(input: { userId: number; name: string }): Promise<unknown>;
  bindConversationProject(input: { userId: number; conversationId: number; projectId: number | null }): Promise<unknown>;
  getProjectKnowledge(input: { userId: number; projectId: number }): Promise<unknown>;
  readProjectDocument(input: { userId: number; projectId: number; path: string; version?: number }): Promise<unknown>;
  saveProjectDocument(input: {
    userId: number;
    projectId: number;
    path: string;
    expectedVersion: number;
    content: string;
    state?: "proposal" | "confirmed";
    conversationId?: number;
    requestId: string;
  }): Promise<unknown>;
  reviewProjectDocument(input: {
    userId: number;
    projectId: number;
    path: string;
    expectedVersion: number;
    state: "proposal" | "confirmed" | "locked";
    requestId: string;
  }): Promise<unknown>;
  searchProjectHistory(input: { userId: number; projectId: number; query: string; conversationId?: number; limit?: number }): Promise<unknown>;
  getMediaAsset?(input: { userId: number; assetId?: number; assetIds?: number[]; includeImage?: boolean }): Promise<unknown>;
}

export interface PlatformMcpWechatPicturePort {
  syncPictureDraft(input: {
    userId: number;
    title: string;
    caption: string;
    assetIds: number[];
    force?: boolean;
    postId?: number;
    categoryId?: string;
    tags?: string[];
    restoreOnly?: boolean;
    previewId?: string;
    appId?: string;
  }): Promise<{
    localPostId: number;
    externalId: string;
    delivery: "draft" | "published";
    articleType: "newspic";
    appId: string;
    nickname: string;
    imageCount: number;
  }>;
}

export interface PlatformMcpMediaUploadPort {
  uploadImage(input: {
    userId: number;
    fileName: string;
    contentType: string;
    bytes: Uint8Array;
  }): Promise<{
    assetId: number;
    url: string;
    contentType: string;
    width: number | null;
    height: number | null;
    fileName: string;
  }>;
}

export class PictureSyncError extends Error {
  constructor(readonly localPostId: number, readonly status: number, message: string, readonly outcomeUnknown: boolean) {
    super(message);
  }
}

export class PlatformMcpPortError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "PlatformMcpPortError";
  }
}

export interface PlatformMcpMailPort {
  recipient(userId: number, event: "completed" | "failed"): Promise<{ enabled: boolean; email: string | null }>;
  send(userId: number, body: {
    clientRequestId: string; recipientEmail: string; subject: string; message: string;
  }): Promise<string>;
}
