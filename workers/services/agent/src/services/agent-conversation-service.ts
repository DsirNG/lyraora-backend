import { projectToolEvent } from "./agent-tool-projection.js";
import type {
  AgentConversationListPage,
  AgentConversationRepository,
  AgentWorkspaceResult,
} from "../interfaces/agent-conversation-repository.js";
import type { AgentConversationRecord } from "../interfaces/agent-run-repository.js";
import type { AgentAttachmentService } from "./agent-attachment-service.js";
import { parseCompactionContent } from "./agent-compaction.js";

function excerpt(value: string, length: number): string {
  return value.length <= length ? value : value.slice(0, length - 1) + "…";
}

export class AgentConversationAccessError extends Error {
  readonly status = 403;
  constructor() {
    super("无权访问此会话，请切换账号或使用对方提供的分享链接");
    this.name = "AgentConversationAccessError";
  }
}

export class AgentConversationService {
  constructor(
    private readonly repository: AgentConversationRepository,
    private readonly attachments?: AgentAttachmentService,
    private readonly mediaPublicBaseUrl?: string,
    private readonly imageUrls?: { refresh(userId: number, contents: string[]): Promise<string[]> },
  ) {}

  async projects(userId: number, page: number) {
    const rows = await this.repository.listProjects(userId, (page - 1) * 50);
    return { items: rows.slice(0, 50), hasMore: rows.length > 50 };
  }

  createProject(userId: number, name: string) {
    return this.repository.createProject(userId, name);
  }

  moveProject(userId: number, id: number, from: number | null, to: number | null) {
    return this.repository.moveProject(userId, id, from, to);
  }

  async create(userId: number, content: string, projectId?: number, requestId?: string): Promise<{ conversation: AgentConversationRecord; messages: [] } | null> {
    const title = excerpt(content.trim() || "请分析我上传的附件。", 40);
    const conversation = await this.repository.createConversation(userId, title, projectId, requestId);
    return conversation ? { conversation, messages: [] } : null;
  }

  rename(userId: number, conversationId: number, title: string) {
    return this.repository.rename(userId, conversationId, title);
  }

  async fork(userId: number, conversationId: number, messageId: number, key: string, content: string) {
    const row = await this.repository.fork(userId, conversationId, messageId, key, excerpt(content.trim(), 40));
    return row ? this.get(userId, row.id) : null;
  }

  async rewind(userId: number, conversationId: number, messageId: number) {
    if (!this.repository.rewind) return { status: "not_found" as const, detail: null };
    const status = await this.repository.rewind(userId, conversationId, messageId);
    if (status !== "ok") return { status, detail: null };
    const detail = await this.get(userId, conversationId);
    return { status: detail ? ("ok" as const) : ("not_found" as const), detail };
  }

  async list(
    userId: number,
    page: number,
    size: number,
    search: string | null,
    projectId?: number,
  ): Promise<AgentConversationListPage> {
    const offset = (page - 1) * size;
    const rows = await this.repository.listConversations(userId, size + 1, offset, search, projectId);
    const hasMore = rows.length > size;
    return {
      items: rows.slice(0, size).map((row) => this.withUnread(row)),
      page,
      size,
      hasMore,
    };
  }

  async get(userId: number, conversationId: number): Promise<{
    workspaceResults: AgentWorkspaceResult[];
    conversation: AgentConversationRecord & { unread: boolean };
    messages: unknown[];
  } | null> {
    const row = await this.repository.findOwnedConversation(userId, conversationId);
    if (!row) return this.inaccessibleConversation(conversationId);
    const [messages, workspaceResults] = await Promise.all([
      this.messages(conversationId, row.userId),
      this.repository.listWorkspaceResults(conversationId, row.userId),
    ]);
    const workspaceContent = await this.refreshImageContents(row.userId, workspaceResults.map((result) => {
      if (result.eventType !== "tool_error" && result.eventType !== "tool_unknown") return result.dataContent;
      return JSON.stringify(projectToolEvent(result.eventType, JSON.parse(result.dataContent)));
    }));
    return {
      conversation: this.withUnread(row),
      messages,
      workspaceResults: workspaceResults.map((result, index) => ({ ...result, dataContent: workspaceContent[index] })),
    };
  }

  async listMessages(userId: number, conversationId: number): Promise<unknown[] | null> {
    if (!await this.repository.findOwnedConversation(userId, conversationId)) {
      return this.inaccessibleConversation(conversationId);
    }
    return this.messages(conversationId, userId);
  }

  async getShared(shareToken: string): Promise<{
    conversation: AgentConversationRecord & { unread: boolean };
    messages: unknown[];
  } | null> {
    const row = await this.repository.findSharedConversation(shareToken);
    if (!row) return null;
    return { conversation: this.withUnread(row), messages: await this.messages(row.id, row.userId, true) };
  }

  async markRead(userId: number, conversationId: number): Promise<AgentConversationRecord | null> {
    const row = await this.repository.updateReadTime(userId, conversationId, new Date().toISOString());
    return row ? this.withUnread(row) : null;
  }

  async setPinned(userId: number, conversationId: number, pinned: boolean): Promise<AgentConversationRecord | null> {
    const row = await this.repository.updatePinned(userId, conversationId, pinned);
    return row ? this.withUnread(row) : null;
  }

  async enableShare(userId: number, conversationId: number): Promise<string | null | undefined> {
    const token = await this.repository.enableShare(userId, conversationId, crypto.randomUUID().replaceAll("-", ""));
    if (token === undefined) await this.inaccessibleConversation(conversationId);
    return token;
  }

  disableShare(userId: number, conversationId: number): Promise<boolean> {
    return this.repository.disableShare(userId, conversationId);
  }

  private async inaccessibleConversation(conversationId: number): Promise<null> {
    // Only check existence after the owner query fails; never read another user's content.
    if (await this.repository.conversationExists(conversationId)) throw new AgentConversationAccessError();
    return null;
  }

  private async messages(conversationId: number, userId: number, shared = false): Promise<unknown[]> {
    const rows = (await this.repository.listMessages(conversationId, userId)).filter(row => !shared || row.kind !== "compaction");
    const attachmentValues = rows.map((row) => {
      let attachments: unknown[] = [];
      if (row.attachmentsJson) {
        try {
          const parsed: unknown = JSON.parse(row.attachmentsJson);
          if (Array.isArray(parsed)) attachments = parsed;
        } catch {
          attachments = [];
        }
      }
      return attachments;
    });
    const refreshed = this.attachments
      ? await this.attachments.refreshStoredMany(userId, attachmentValues)
      : attachmentValues;
    const parsedCompactions = rows.map((row) =>
      row.kind === "compaction" ? parseCompactionContent(row.content, row.id) : null);
    const rawContents = rows.map((row, index) =>
      parsedCompactions[index] ? parsedCompactions[index]!.summary : row.content);
    const content = await this.refreshArtifactContents(
      userId,
      await this.refreshImageContents(userId, rawContents),
    );
    return rows.map((row, index) => ({
      id: row.id,
      conversationId: row.conversationId,
      runVersion: row.runVersion,
      role: row.role,
      kind: row.kind,
      toolName: row.toolName,
      invocationId: row.invocationId,
      content: content[index],
      ...(parsedCompactions[index]?.meta ? { compactionMeta: parsedCompactions[index]!.meta } : {}),
      attachments: refreshed[index] ?? [],
      createdAt: row.createdAt,
    }));
  }

  private refreshImageContents(userId: number, contents: string[]): Promise<string[]> {
    const normalized = contents.map((content) => this.refreshMediaUrls(content));
    return this.imageUrls ? this.imageUrls.refresh(userId, normalized) : Promise.resolve(normalized);
  }

  /** Resolve owned document and sandbox image attachments again so history never depends on an expired signed URL. */
  private async refreshArtifactContents(userId: number, contents: string[]): Promise<string[]> {
    if (!this.attachments) return contents;
    const artifacts = contents.map((content) => {
      try {
        const parsed: unknown = JSON.parse(content);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        const row = parsed as Record<string, unknown>;
        const artifact = row.artifact && typeof row.artifact === "object" && !Array.isArray(row.artifact)
          ? row.artifact as Record<string, unknown> : row;
        if ((artifact.type === "artifact" || artifact.kind === "document") && Array.isArray(artifact.files)) {
          return { parsed, kind: "files" as const, entries: artifact.files };
        }
        if (artifact.kind === "gallery" && Array.isArray(artifact.items)) {
          return { parsed, kind: "gallery" as const, entries: artifact.items };
        }
        return null;
      } catch { return null; }
    });
    const positions: Array<{ target: Record<string, unknown>; id: number; mode: "files" | "gallery" }> = [];
    for (const artifact of artifacts) for (const value of artifact?.entries ?? []) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      if (typeof entry.attachmentId === "number" && Number.isSafeInteger(entry.attachmentId) && entry.attachmentId > 0) {
        positions.push({ target: entry, id: entry.attachmentId, mode: artifact!.kind });
      }
    }
    if (!positions.length) return contents;
    // One batch ownership lookup covers every file and gallery page; avoid the five-upload limit per user message.
    const refreshed = await this.attachments.refreshStoredMany(userId, positions.map((value) => [{ id: value.id }]));
    positions.forEach(({ target, mode }, index) => {
      const reference = refreshed[index]?.[0];
      if (mode === "files") {
        if (reference) {
          target.url = reference.url;
          target.contentType = reference.contentType;
          target.size = reference.size;
          if (typeof reference.mediaAssetId === "number" && reference.mediaAssetId > 0) {
            target.assetId = reference.mediaAssetId;
          }
        } else {
          delete target.url;
        }
      } else if (reference && reference.contentType.toLowerCase().startsWith("image/")) {
        target.url = reference.url;
        if (typeof reference.mediaAssetId === "number" && reference.mediaAssetId > 0 && target.assetId == null) {
          target.assetId = reference.mediaAssetId;
        }
      } else {
        delete target.url;
      }
    });
    return contents.map((content, index) => artifacts[index] ? JSON.stringify(artifacts[index]!.parsed) : content);
  }

  /** Rewrite only our legacy public-image URLs; durable history remains unchanged. */
  private refreshMediaUrls(content: string): string {
    if (!this.mediaPublicBaseUrl) return content;
    const base = new URL(this.mediaPublicBaseUrl);
    if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) return content;
    return content.replace(
      /https:\/\/dinqor-content-automation\.dinqor\.workers\.dev\/api\/public\/blog\/media\/(?=[1-9]\d{0,17}\/\d{4}\/(?:0[1-9]|1[0-2])\/[0-9a-f-]{36}\.(?:png|jpg|webp|gif)(?:[\s"'<>\x60)\]\\]|$))/g,
      () => base.toString().replace(/\/+$/, "") + "/",
    );
  }

  private withUnread<T extends AgentConversationRecord>(row: T): T & { unread: boolean } {
    const completedAt = row.lastCompletedAt ? Date.parse(row.lastCompletedAt) : NaN;
    const readAt = row.lastReadAt ? Date.parse(row.lastReadAt) : NaN;
    return {
      ...row,
      unread: Number.isFinite(completedAt) && (!Number.isFinite(readAt) || readAt < completedAt),
    };
  }
}
