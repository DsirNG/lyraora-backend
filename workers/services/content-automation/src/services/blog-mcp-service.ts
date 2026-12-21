import { BlogPostCreationService } from "./blog-post-creation-service.js";
import { BlogManagementError, BlogManagementService } from "./blog-management-service.js";

/** MCP operations over Content Automation's owner-scoped article use cases. */
export class BlogMcpService {
  constructor(
    private readonly creation: BlogPostCreationService,
    private readonly management: BlogManagementService,
  ) {}

  async list(userId: number, page: number, size: number, search: string) {
    this.validateOwner(userId);
    const result = await this.management.listMine(userId, null, search, page, size);
    return {
      ...result,
      records: result.records.map(({ content: _content, ...metadata }) => metadata),
    };
  }

  get(userId: number, postId: number) {
    this.validateOwner(userId);
    return this.management.findMine(userId, postId);
  }

  create(userId: number, input: {
    idempotencyKey: string; title: string; content: string; summary?: string | null;
    categoryId?: string | null; coverImage?: string | null; tags?: string[] | null; publish: boolean;
  }) {
    this.validateOwner(userId);
    return this.creation.create({
      userId, idempotencyKey: input.idempotencyKey, title: input.title, content: input.content,
      summary: input.summary, categoryId: input.categoryId?.trim() || "backend",
      coverImage: input.coverImage, tags: input.tags,
      publish: input.publish,
    });
  }

  async update(userId: number, postId: number, input: Record<string, unknown>) {
    this.validateOwner(userId);
    const { status, ...fields } = input;
    if (status !== undefined && status !== 0 && status !== 1) {
      // 回收站走 delete_post；这里只允许草稿(0)与公开(1)之间切换，
      // 这样已有草稿可以直接公开，不必新建一篇重复稿。
      throw new BlogManagementError(400, "status 只能是 0（草稿）或 1（公开）");
    }
    let post = Object.keys(fields).length > 0
      ? await this.management.update(userId, postId, fields)
      : null;
    if (status !== undefined) {
      post = await this.management.updateStatus(userId, postId, { status });
    }
    return post ?? this.management.findMine(userId, postId);
  }

  linkPlatformSync(userId: number, postId: number, input: Record<string, unknown>) {
    this.validateOwner(userId);
    return this.management.markPlatformSynced(userId, postId, input);
  }

  async delete(userId: number, postId: number): Promise<void> {
    this.validateOwner(userId);
    await this.management.moveToTrash(userId, postId);
  }

  private validateOwner(userId: number): void {
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error("Invalid MCP article owner");
  }
}
