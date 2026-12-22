import type { BlogMediaRepository } from "../interfaces/blog-media-repository.js";
import { ExternalPublicationError, type ExternalPublicationService } from "./external-publication-service.js";
import { extractImagesFromMarkdown, extractPictureCaption } from "./blog-public-service.js";
import { BlogPostCreationError, BlogPostCreationService } from "./blog-post-creation-service.js";
import { BlogManagementError, BlogManagementService } from "./blog-management-service.js";

/** MCP operations over Content Automation's owner-scoped article use cases. */
export class BlogMcpService {
  constructor(
    private readonly creation: BlogPostCreationService,
    private readonly management: BlogManagementService,
    private readonly media?: BlogMediaRepository,
    private readonly publication?: ExternalPublicationService,
    private readonly catalog?: Pick<import("../interfaces/blog-public.js").BlogPublicRepository, "listCategories">,
  ) {}

  categories() {
    if (!this.catalog) throw new BlogPostCreationError(503, "分类服务不可用");
    return this.catalog.listCategories();
  }

  async picture(userId: number, body: Record<string, unknown>) {
    this.validateOwner(userId);
    const { appId, fingerprint, title, caption, assetIds, recoveredDraftId } = body;
    if (!this.media || !this.publication) throw new BlogPostCreationError(503, "贴图服务不可用");
    if (typeof appId !== "string" || !/^[\w-]{1,100}$/.test(appId)
      || typeof fingerprint !== "string" || !/^[a-f0-9-]{36}$/.test(fingerprint)
      || typeof title !== "string" || !title.trim() || title.length > 32
      || typeof caption !== "string" || !caption.trim() || caption.length > 1000
      || !Array.isArray(assetIds) || !assetIds.length || assetIds.length > 20
      || !assetIds.every(id => Number.isSafeInteger(id) && id > 0) || new Set(assetIds).size !== assetIds.length
      || (recoveredDraftId !== undefined && (typeof recoveredDraftId !== "string" || !recoveredDraftId || body.force))) {
      throw new BlogPostCreationError(400, "贴图参数无效");
    }
    const media = this.media;
    const assets = await Promise.all(assetIds.map(async id => {
      const asset = await media.findOwned(userId, id);
      if (!asset?.contentType.startsWith("image/")) throw new BlogPostCreationError(404, "贴图素材不存在");
      return asset;
    }));
    const urls = assets.map(asset => asset.url);
    const content = ["<!-- post_type: picture -->", ...urls.map(url => `![](${url})`), caption.trim()].join("\n\n");
    if (extractImagesFromMarkdown(content).length !== urls.length || extractPictureCaption(content, true) !== caption.trim()) {
      throw new BlogPostCreationError(400, "贴图文案不能包含额外图片或隐藏标记");
    }
    const postId = body.postId;
    if (postId !== undefined && (typeof postId !== "number" || !Number.isSafeInteger(postId) || postId < 1)) {
      throw new BlogPostCreationError(400, "文章编号格式不正确");
    }
    const existing = postId ? await this.management.findMine(userId, postId) : null;
    if (postId && !existing) throw new BlogPostCreationError(404, "文章不存在");
    const draft = existing ?? await this.create(userId, {
      categoryId: typeof body.categoryId === "string" ? body.categoryId : null,
      tags: body.tags as string[] | undefined,
      idempotencyKey: `wxpic:${appId}:${fingerprint}`, title, content, summary: caption, coverImage: urls[0], publish: false,
    });
    if (!draft || draft.status === -1) throw new BlogPostCreationError(404, "文章不存在");
    if (existing && (existing.postType !== "picture" || existing.title !== title.trim()
      || extractPictureCaption(existing.content, true) !== caption.trim()
      || existing.images.length !== urls.length || existing.images.some((url, index) => {
        const asset = assets[index]!;
        const raw = url.split(/[?#]/)[0]!;
        return raw !== asset.url && (!asset.storedName || !raw.endsWith("/" + asset.storedName));
      }))) {
      throw new BlogPostCreationError(409, "贴图参数与本地文章不一致");
    }
    if (!postId && (draft.content !== content.trim() || draft.title !== title.trim())) {
      throw new BlogPostCreationError(409, "本地贴图已修改或移入回收站，请在文章管理中核对");
    }
    try {
      const receipt = await this.publication.sync(userId, draft.id, "wechat_mp", {}, {
        force: body.force === true, recoveredDraftId,
        requestedPicture: { appId, title, caption, assetIds },
      });
      return { localPostId: draft.id, ...receipt };
    } catch (error) {
      if (!(error instanceof ExternalPublicationError)) throw error;
      return { localPostId: draft.id, error: error.message, status: error.status, outcomeUnknown: error.outcomeUnknown };
    }
  }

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
    if (!input.categoryId?.trim()) throw new BlogPostCreationError(400, "请用 list_categories 查询并指定 categoryId");
    return this.creation.create({
      userId, idempotencyKey: input.idempotencyKey, title: input.title, content: input.content,
      summary: input.summary, categoryId: input.categoryId.trim(),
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
