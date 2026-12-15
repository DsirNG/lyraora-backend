export type AgentPublicationPlatform = "csdn" | "juejin" | "wechat_mp";

export interface AgentPublicationResult {
  platform: AgentPublicationPlatform;
  externalId: string;
  url: string | null;
  coverSource?: "post_cover" | "inline_image" | "fallback";
  draftAction?: "updated" | "created";
  inlineImageCount?: number;
  inlineImageUploadedCount?: number;
}

/** Cross-service port for Content-owned, owner-scoped external publication attempts. */
export interface AgentPublicationPort {
  findSucceeded(userId: number, postId: number, platform: AgentPublicationPlatform): Promise<AgentPublicationResult | null>;
  sync(
    userId: number,
    postId: number,
    platform: AgentPublicationPlatform,
    options?: { force?: boolean },
  ): Promise<AgentPublicationResult>;
}
