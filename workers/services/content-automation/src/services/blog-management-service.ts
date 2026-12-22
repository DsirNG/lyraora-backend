import type { ArticleContentStorage } from "../interfaces/blog-post-creation.js";
import type { BlogManagementRepository, BodyChange, ManagedBlogPost, PlatformSyncLink } from "../interfaces/blog-management-repository.js";
import {
  detectPostType,
  extractImagesFromMarkdown,
  extractPictureCaption,
  resolvePersistedCoverImage,
} from "./blog-public-service.js";

const INLINE_CONTENT_LIMIT_BYTES = 256 * 1024;
const MAX_CONTENT_BYTES = 2 * 1024 * 1024;
const MAX_TAGS = 8;

export class BlogManagementError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "BlogManagementError";
  }
}

function validateWechatUrl(url: URL) {
  if (url.origin !== "https://mp.weixin.qq.com" || url.username || url.password
    || !(/^\/s\/[\w-]+$/.test(url.pathname) || (url.pathname === "/s" && url.searchParams.get("__biz")
      && url.searchParams.get("mid") && url.searchParams.get("idx") && url.searchParams.get("sn")))) {
    throw new BlogManagementError(400, "请填写微信公众平台已发布文章的 HTTPS 链接");
  }
}

export class BlogManagementService {
  constructor(
    private readonly repository: BlogManagementRepository,
    private readonly contentStorage: ArticleContentStorage,
    private readonly now: () => Date = () => new Date(),
    private readonly signCoverUrl?: (url: string) => Promise<string>,
    private readonly signContentUrls?: (content: string) => Promise<string>,
  ) {}

  async listMine(userId: number, status: number | null, search: string, page: number, size: number) {
    const normalizedStatus = this.normalizeFilterStatus(status);
    const safePage = Math.max(1, page);
    const safeSize = Math.min(Math.max(1, size), 50);
    const result = await this.repository.listMine(userId, normalizedStatus, search, safePage, safeSize);
    return { ...result, records: await Promise.all(result.records.map((post) => this.toResponse(post))) };
  }

  async findMine(userId: number, postId: number) {
    const post = await this.repository.findMine(userId, postId);
    return post ? this.toResponse(post) : null;
  }

  // Edit against stored text, not the short-lived signed URLs rendered in the normal detail response.
  private async rawBody(inline: string | null | undefined, key: string | null | undefined) {
    if (inline != null) return inline;
    if (key) return this.contentStorage.read(key);
    throw new BlogManagementError(409, "正文版本不可用，请重新读取文章");
  }

  async readBodySegment(userId: number, postId: number, offset: number, limit: number, locate: string | null) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 2 || limit > 4000
        || (locate != null && (!locate.trim() || locate.length > Math.min(120, limit)))) {
      throw new BlogManagementError(400, "文章分段范围或查找文本无效");
    }
    const post = await this.requireOwned(userId, postId);
    const text = await this.rawBody(post.contentInline, post.contentObjectKey);
    if (offset > text.length) throw new BlogManagementError(400, "文章分段起点超出正文");
    if (locate) {
      const at = text.indexOf(locate, offset);
      if (at < 0) throw new BlogManagementError(404, "没有找到指定正文片段");
      offset = Math.max(offset, at - Math.min(160, Math.floor(limit / 4), limit - locate.length));
    }
    // Offsets are UTF-16 code units. Do not cut surrogate pairs at either boundary.
    const insidePair = (i: number) => i > 0 && i < text.length && text.charCodeAt(i - 1) >= 0xd800
      && text.charCodeAt(i - 1) <= 0xdbff && text.charCodeAt(i) >= 0xdc00 && text.charCodeAt(i) <= 0xdfff;
    if (insidePair(offset)) offset--;
    let end = Math.min(text.length, offset + limit);
    if (insidePair(end)) end--;
    return { id: post.id, title: post.title, summary: post.summary, category: post.category, status: post.status,
      tags: post.tags, coverImage: post.coverImage, bodyVersion: post.bodyVersion,
      canRestore: post.previousBodyInline != null || Boolean(post.previousBodyKey),
      offset, totalChars: text.length, nextOffset: end < text.length ? end : null, content: text.slice(offset, end) };
  }

  private async applyBodyEdit(post: ManagedBlogPost, input: unknown): Promise<string> {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new BlogManagementError(400, "正文编辑参数无效");
    const edit = input as Record<string, unknown>;
    if (edit.version !== 1 || !post.bodyVersion || edit.bodyVersion !== post.bodyVersion) {
      throw new BlogManagementError(409, "正文已变化，请重新读取后再修改");
    }
    if (edit.restorePrevious === true && edit.before === undefined && edit.after === undefined) {
      return this.rawBody(post.previousBodyInline, post.previousBodyKey);
    }
    const { before, after } = edit;
    if (edit.restorePrevious !== undefined || typeof before !== "string" || !before.trim() || before.length > 4000
        || typeof after !== "string" || after.length > 12000 || after === before) {
      throw new BlogManagementError(400, "请提供需要替换的唯一原文片段及新文本");
    }
    const current = await this.rawBody(post.contentInline, post.contentObjectKey);
    const index = current.indexOf(before);
    if (index < 0 || index !== current.lastIndexOf(before)) {
      throw new BlogManagementError(409, "原文片段不存在或不唯一，请重新读取并补充相邻文字");
    }
    const result = current.slice(0, index) + after + current.slice(index + before.length);
    if (!result.trim()) throw new BlogManagementError(400, "局部编辑不能清空文章");
    return result;
  }

  async update(userId: number, postId: number, input: unknown) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new BlogManagementError(400, "请求体不能为空");
    }
    const existing = await this.requireOwned(userId, postId);
    const body = { ...input } as Record<string, unknown>;
    if ("wechatPublishedUrl" in body) {
      const { wechatPublishedUrl, wechatExternalId } = body;
      if (Object.keys(body).length !== 2 || typeof wechatPublishedUrl !== "string" || wechatPublishedUrl.length > 2048
        || typeof wechatExternalId !== "string" || !wechatExternalId || !URL.canParse(wechatPublishedUrl)) {
        throw new BlogManagementError(400, "请填写有效的微信文章链接");
      }
      const url = new URL(wechatPublishedUrl);
      validateWechatUrl(url);
      if (!await this.repository.saveWechatLink(userId, postId, wechatExternalId, url.href)) {
        throw new BlogManagementError(409, "微信同步记录已变更，请刷新后再试");
      }
      return this.findMine(userId, postId);
    }
    const editing = body.bodyEdit !== undefined;
    if (editing) {
      if (body.content !== undefined) throw new BlogManagementError(400, "禁止同时提交局部编辑和完整正文");
      body.content = await this.applyBodyEdit(existing, body.bodyEdit);
    }
    const patch: Record<string, string | number | null> = {};
    let tags: string[] | undefined;

    if (body.title !== undefined && body.title !== null) {
      if (typeof body.title !== "string" || !body.title.trim() || body.title.trim().length > 300) {
        throw new BlogManagementError(400, "文章标题格式不正确");
      }
      patch.title = body.title.trim();
    }
    if (body.summary !== undefined && body.summary !== null) {
      if (typeof body.summary !== "string" || body.summary.length > 2_000) {
        throw new BlogManagementError(400, "文章摘要格式不正确");
      }
      patch.summary = body.summary;
    }
    if (body.categoryId !== undefined && body.categoryId !== null) {
      if (typeof body.categoryId !== "string" || !body.categoryId.trim() || body.categoryId.length > 200) {
        throw new BlogManagementError(400, "文章分类格式不正确");
      }
      const categoryId = body.categoryId.trim();
      if (!await this.repository.categoryExists(categoryId)) {
        throw new BlogManagementError(400, "文章分类不存在");
      }
      patch.categoryId = categoryId;
    }
    if (body.coverImage !== undefined && body.coverImage !== null) {
      if (typeof body.coverImage !== "string" || body.coverImage.length > 2_000) {
        throw new BlogManagementError(400, "封面图片地址格式不正确");
      }
      const nextExplicit = body.coverImage.trim() || null;
      const bodyForCover = typeof body.content === "string"
        ? body.content
        : (existing.contentInline ?? null);
      patch.coverImage = nextExplicit ?? resolvePersistedCoverImage(null, bodyForCover);
    } else if (!existing.coverImage?.trim() && typeof body.content === "string") {
      patch.coverImage = resolvePersistedCoverImage(null, body.content);
    }
    if (body.tags !== undefined && body.tags !== null) {
      if (!Array.isArray(body.tags) || body.tags.some((tag) => typeof tag !== "string" || tag.length > 100)) {
        throw new BlogManagementError(400, "文章标签格式不正确");
      }
      tags = [...new Set((body.tags as string[]).map((tag) => tag.trim()).filter(Boolean))].slice(0, MAX_TAGS);
    }

    const { contentObjectKey: oldObjectKey, previousBodyKey } = existing;
    let newObjectKey: string | null = null;
    let bodyChange: BodyChange | undefined;
    if (body.content !== undefined && body.content !== null) {
      if (typeof body.content !== "string") throw new BlogManagementError(400, "文章正文格式不正确");
      const byteLength = new TextEncoder().encode(body.content).byteLength;
      if (byteLength > MAX_CONTENT_BYTES) throw new BlogManagementError(413, "文章正文不能超过 2 MiB");
      bodyChange = { expected: existing.bodyVersion, next: crypto.randomUUID(), keepPrevious: editing };
      if (byteLength > INLINE_CONTENT_LIMIT_BYTES) {
        newObjectKey = `posts/${userId}/${crypto.randomUUID()}.md`;
        await this.contentStorage.write(newObjectKey, body.content);
        patch.contentInline = null;
        patch.contentObjectKey = newObjectKey;
      } else {
        patch.contentInline = body.content;
        patch.contentObjectKey = null;
      }
      if (body.content.trim()) {
        patch.readTime = `${Math.max(1, Math.floor(body.content.length / 500))} min`;
      }
    }

    if (Object.keys(patch).length === 0 && tags === undefined) {
      throw new BlogManagementError(400, "至少提供一个需要更新的字段");
    }

    // A thrown commit may have succeeded. Never delete a possibly live object on an uncertain
    // result; only the definite zero-row CAS below can discard the candidate immediately.
    const updated = await this.repository.update(userId, postId, patch, tags, bodyChange);
    if (!updated) {
      if (newObjectKey) await this.deleteQuietly(newObjectKey);
      if (bodyChange) throw new BlogManagementError(409, "正文版本冲突，请重新读取后再修改");
      throw new BlogManagementError(404, "文章不存在");
    }
    if (bodyChange) {
      // The old current object is the undo snapshot. Retire only unreferenced older objects.
      if (previousBodyKey) await this.deleteQuietly(previousBodyKey);
      if (!editing && oldObjectKey) await this.deleteQuietly(oldObjectKey);
    }

    // The edit contract acknowledges the CAS only. Avoid a second OSS read or returning a
    // concurrently edited body as the result of this mutation. Ordinary editor PUTs are unchanged.
    if (editing) return { id: postId, title: patch.title ?? existing.title, status: existing.status, bodyEditApplied: 1 };
    const result = await this.repository.findMine(userId, postId);
    if (!result) throw new BlogManagementError(404, "文章不存在");
    return this.toResponse(result);
  }

  async updateStatus(userId: number, postId: number, input: unknown) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new BlogManagementError(400, "状态不能为空");
    }
    const status = (input as Record<string, unknown>).status;
    if (status !== -1 && status !== 0 && status !== 1) {
      throw new BlogManagementError(400, "不支持的文章状态");
    }
    const existing = await this.requireOwned(userId, postId);
    const publishedAt = status === 1 && existing.publishedAt === null
      ? this.now().toISOString().slice(0, 10)
      : null;
    if (!await this.repository.updateStatus(userId, postId, status, publishedAt)) {
      throw new BlogManagementError(404, "文章不存在");
    }
    return this.findMine(userId, postId);
  }

  /**
   * 回填站外同步关联：产物已在站外存在（例如贴图先同步到公众号草稿箱、
   * 本站文章是后补的），只补记录让「已同步」标记和跳转地址成立，不向站外发任何请求。
   */
  async markPlatformSynced(userId: number, postId: number, input: unknown) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new BlogManagementError(400, "同步关联参数不能为空");
    }
    const body = input as Record<string, unknown>;
    const platform = body.platform;
    if (platform !== "csdn" && platform !== "juejin" && platform !== "wechat_mp") {
      throw new BlogManagementError(400, "不支持的同步平台");
    }
    const externalId = typeof body.externalId === "string" ? body.externalId.trim() : "";
    if (!externalId || externalId.length > 200) {
      throw new BlogManagementError(400, "站外产物标识格式不正确");
    }
    let url: string | null = null;
    if (body.url !== undefined && body.url !== null && body.url !== "") {
      if (typeof body.url !== "string" || body.url.length > 2_000) {
        throw new BlogManagementError(400, "站外链接格式不正确");
      }
      let parsed: URL;
      try { parsed = new URL(body.url.trim()); } catch {
        throw new BlogManagementError(400, "站外链接格式不正确");
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new BlogManagementError(400, "站外链接必须是 http/https 地址");
      }
      if (platform === "wechat_mp") validateWechatUrl(parsed);
      url = parsed.toString();
    }
    const delivery = body.delivery === undefined || body.delivery === null
      ? (platform === "wechat_mp" ? "draft" : "published")
      : body.delivery;
    if (delivery !== "draft" && delivery !== "published") {
      throw new BlogManagementError(400, "同步产物形态必须是 draft 或 published");
    }
    await this.requireOwned(userId, postId);
    if (platform === "wechat_mp" && (delivery === "published") !== Boolean(url)) {
      throw new BlogManagementError(400, "请填写有效的微信文章链接");
    }
    const link: PlatformSyncLink = { platform, externalId, url, delivery };
    if (!await this.repository.linkPlatformSync(userId, postId, link, this.now().toISOString())) {
      throw new BlogManagementError(409, "同步记录已变化或正在投递，请刷新后重试");
    }
    return this.findMine(userId, postId);
  }

  async moveToTrash(userId: number, postId: number): Promise<void> {
    await this.requireOwned(userId, postId);
    if (!await this.repository.moveToTrash(userId, postId)) throw new BlogManagementError(404, "文章不存在");
  }

  async permanentlyDelete(userId: number, postId: number): Promise<void> {
    const existing = await this.requireOwned(userId, postId);
    if (existing.status !== -1) throw new BlogManagementError(400, "仅回收站中的文章可以彻底删除");
    if (!await this.repository.permanentlyDelete(userId, postId)) throw new BlogManagementError(404, "文章不存在");
    if (existing.contentObjectKey) await this.deleteQuietly(existing.contentObjectKey);
    if (existing.previousBodyKey) await this.deleteQuietly(existing.previousBodyKey);
  }

  publishedPostId(userId: number, requestId: string): Promise<number | null> {
    const normalized = requestId.trim();
    return normalized ? this.repository.publishedPostId(userId, normalized) : Promise.resolve(null);
  }

  publishRhythm(userId: number) {
    return this.repository.publishRhythm(userId, this.now().toISOString().slice(0, 10));
  }

  manageStats(userId: number) {
    return this.repository.manageStats(userId, this.now().toISOString().slice(0, 10));
  }

  private async requireOwned(userId: number, postId: number): Promise<ManagedBlogPost> {
    const post = await this.repository.findById(postId);
    if (!post) throw new BlogManagementError(404, "文章不存在");
    if (post.userId !== userId) throw new BlogManagementError(403, "无权操作该文章");
    return post;
  }

  private normalizeFilterStatus(status: number | null): number | null {
    if (status === null || status === 0 || status === 1 || status === -1) return status;
    throw new BlogManagementError(400, "状态参数必须是 0、1 或 -1");
  }

  private async toResponse(post: ManagedBlogPost) {
    let content = post.contentInline ?? (post.contentObjectKey
      ? await this.contentStorage.read(post.contentObjectKey)
      : null);
    if (content && this.signContentUrls) {
      try {
        content = await this.signContentUrls(content);
      } catch {
        // Keep stored content if signing is unavailable.
      }
    }
    const rawImages = extractImagesFromMarkdown(content);
    const captionText = extractPictureCaption(content);
    const postType = post.nativePicture ? "picture" : detectPostType(content, rawImages, captionText);
    const coverCandidate = post.coverImage?.trim() || rawImages[0] || null;
    let coverImage = coverCandidate;
    if (coverImage && this.signCoverUrl) {
      try {
        coverImage = await this.signCoverUrl(coverImage);
      } catch {
        // Keep stored URL if signing is unavailable.
      }
    }
    const images = rawImages.length > 0
      ? await Promise.all(rawImages.map(async (url) => {
        if (!this.signCoverUrl) return url;
        try {
          return await this.signCoverUrl(url);
        } catch {
          return url;
        }
      }))
      : [];
    return {
      id: post.id,
      title: post.title,
      summary: post.summary,
      content,
      category: post.category,
      categoryName: post.categoryName,
      coverImage,
      postType,
      images,
      caption: postType === "picture" ? (captionText || post.summary || null) : null,
      tags: post.tags,
      userId: post.userId,
      author: post.author,
      date: post.date,
      readTime: post.readTime,
      tips: post.tips,
      views: post.views,
      status: post.status,
      csdnSynced: post.csdnSynced,
      juejinSynced: post.juejinSynced,
      wechatMpSynced: post.wechatMpSynced,
      wechatMpStatus: post.wechatMpStatus ?? null,
      nativePicture: Boolean(post.nativePicture),
      platformSync: post.platformSync ?? [],
    };
  }

  private async deleteQuietly(objectKey: string): Promise<void> {
    try {
      await this.contentStorage.delete(objectKey);
    } catch {
      // OSS lifecycle cleanup removes objects left behind by a failed compensation.
    }
  }
}
