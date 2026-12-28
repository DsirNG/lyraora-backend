import { publicPostOffsets } from "./public-post-counts.js";
import type { ArticleContentReader } from "../interfaces/external-publication.js";
import type {
  BlogPostRecord,
  BlogPublicRepository,
} from "../interfaces/blog-public.js";

export type BlogPostType = "article" | "picture";

export interface AuthorPublicProfile {
  userId?: number;
  handle: string;
  name: string;
  avatar: string | null;
  bio?: string | null;
  email?: string | null;
  tier?: string | null;
  verified?: boolean;
}

export interface BlogPostResponse {
  id: number;
  title: string;
  summary: string;
  content: string | null;
  category: string;
  categoryName: string | null;
  coverImage: string | null;
  postType: BlogPostType;
  images: string[];
  caption: string | null;
  tags: string[];
  userId: number | null;
  author: string;
  authorHandle: string | null;
  authorAvatar: string | null;
  authorVerified: boolean;
  date: string | null;
  readTime: string;
  tips: string | null;
  views: number;
  status: number;
  csdnSynced: boolean;
  juejinSynced: boolean;
}

const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+"[^"]*")?\s*\)/g;
const HTML_IMAGE_RE = /<img\b[^>]*?\bsrc=["']([^"']+)["'][^>]*>/gi;
const PICTURE_MARKER_RE = /<!--\s*post[_-]?type\s*:\s*(?:picture|newspic|gallery)\s*-->/i;
const ARTICLE_MARKER_RE = /<!--\s*post[_-]?type\s*:\s*article\s*-->/i;
const FRONTMATTER_PICTURE_RE = /^---\s*[\r\n]+[\s\S]*?\b(?:type|postType|post_type)\s*:\s*(?:picture|newspic|gallery)\b[\s\S]*?[\r\n]+---/i;
const FRONTMATTER_ARTICLE_RE = /^---\s*[\r\n]+[\s\S]*?\b(?:type|postType|post_type)\s*:\s*article\b[\s\S]*?[\r\n]+---/i;

function isSafeImageUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  return /^(https?:\/\/|\/)/i.test(trimmed);
}

export const DEFAULT_COVER_IMAGE_URL = "https://www.lyraora.com/default-cover.svg";

/**
 * Resolve the cover image to persist into blog_post.cover_image:
 * explicit cover -> first image in content -> unified platform default cover.
 */
export function resolvePersistedCoverImage(
  explicitCover: string | null | undefined,
  content: string | null | undefined,
): string {
  const trimmed = explicitCover?.trim();
  if (trimmed) return trimmed;
  const firstImage = extractImagesFromMarkdown(content).find((url) => /^https?:\/\//i.test(url));
  return firstImage || DEFAULT_COVER_IMAGE_URL;
}

/** Extract unique image URLs from markdown/HTML body in document order. */
export function extractImagesFromMarkdown(content: string | null | undefined): string[] {
  if (!content) return [];
  const seen = new Set<string>();
  const images: string[] = [];
  const push = (raw: string | undefined) => {
    const cleaned = (raw ?? "").trim();
    if (!isSafeImageUrl(cleaned) || seen.has(cleaned)) return;
    seen.add(cleaned);
    images.push(cleaned);
  };
  for (const match of content.matchAll(MARKDOWN_IMAGE_RE)) push(match[1] ?? match[2]);
  for (const match of content.matchAll(HTML_IMAGE_RE)) push(match[1]);
  return images;
}

/** Strip markdown/HTML images and picture-type comments to derive concise caption copy. */
export function extractPictureCaption(content: string | null | undefined, preserveSpacing = false): string {
  if (!content) return "";
  const caption = content
    .replace(FRONTMATTER_PICTURE_RE, "")
    .replace(PICTURE_MARKER_RE, "")
    .replace(MARKDOWN_IMAGE_RE, "")
    .replace(HTML_IMAGE_RE, "")
    .replace(/^\s*<!--[\s\S]*?-->\s*/gm, "")
    .trim();
  return preserveSpacing ? caption : caption.replace(/\n{3,}/g, "\n\n");
}

/**
 * Identify image-first ("贴图" / newspic) posts without requiring a schema migration:
 * explicit marker/frontmatter wins, otherwise multi-image short-copy posts are promoted.
 */
export function detectPostType(
  content: string | null | undefined,
  images: string[],
  caption: string,
): BlogPostType {
  if (content && (ARTICLE_MARKER_RE.test(content) || FRONTMATTER_ARTICLE_RE.test(content))) {
    return "article";
  }
  if (content && (PICTURE_MARKER_RE.test(content) || FRONTMATTER_PICTURE_RE.test(content))) {
    return "picture";
  }
  if (images.length >= 6) return "picture";
  if (images.length >= 2) {
    const plainLength = caption.replace(/\s+/g, "").length;
    if (plainLength <= 800) return "picture";
  }
  return "article";
}

function toResponse(
  row: BlogPostRecord,
  content: string | null = null,
  meta: {
    postType: BlogPostType;
    images: string[];
    caption: string | null;
    authorHandle?: string | null;
    authorAvatar?: string | null;
    authorVerified?: boolean;
  } = {
    postType: "article",
    images: [],
    caption: null,
    authorHandle: null,
    authorAvatar: null,
    authorVerified: false,
  },
): BlogPostResponse {
  return {
    id: row.id,
    title: row.title,
    summary: row.summary,
    content,
    category: row.category,
    categoryName: row.categoryName,
    coverImage: row.coverImage,
    postType: meta.postType,
    images: meta.images,
    caption: meta.caption,
    tags: row.tags,
    userId: row.userId,
    author: row.author,
    authorHandle: meta.authorHandle ?? null,
    authorAvatar: meta.authorAvatar ?? null,
    authorVerified: Boolean(meta.authorVerified),
    date: row.date,
    readTime: row.readTime,
    tips: row.tips,
    views: row.views + publicPostOffsets(row.id, row.userId).views,
    status: row.status,
    csdnSynced: Boolean(row.csdnSynced),
    juejinSynced: Boolean(row.juejinSynced),
  };
}

export class BlogPublicService {
  constructor(
    private readonly repository: BlogPublicRepository,
    private readonly contentReader: ArticleContentReader,
    private readonly now: () => Date = () => new Date(),
    private readonly signCoverUrl?: (url: string) => Promise<string>,
    private readonly signContentUrls?: (content: string) => Promise<string>,
    private readonly loadAuthorProfiles?: (userIds: number[]) => Promise<Map<number, AuthorPublicProfile>>,
    private readonly resolveAuthorByHandle?: (handle: string) => Promise<AuthorPublicProfile | null>,
  ) {}

  private async fetchAuthorProfiles(userIds: Array<number | null | undefined>): Promise<Map<number, AuthorPublicProfile>> {
    if (!this.loadAuthorProfiles) return new Map();
    const ids = [...new Set(userIds.filter((id): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0))];
    if (ids.length === 0) return new Map();
    try {
      return await this.loadAuthorProfiles(ids);
    } catch {
      return new Map();
    }
  }

  async listPublished(input: {
    page: number;
    size: number;
    category: string;
    tag: string;
    search: string;
    userId?: number | null;
  }) {
    const page = Math.max(input.page, 1);
    const size = Math.min(Math.max(input.size, 1), 50);
    const result = await this.repository.listPublished({ ...input, page, size });
    const profiles = await this.fetchAuthorProfiles(result.records.map((row) => row.userId));
    return {
      ...result,
      records: await Promise.all(
        result.records.map((row) => this.presentRow(row, null, row.userId ? profiles.get(row.userId) : undefined)),
      ),
    };
  }

  async recentPublished(limit: number): Promise<BlogPostResponse[]> {
    const safeLimit = Math.min(Math.max(limit, 1), 50);
    const rows = await this.repository.recentPublished(safeLimit);
    const profiles = await this.fetchAuthorProfiles(rows.map((row) => row.userId));
    return Promise.all(
      rows.map((row) => this.presentRow(row, null, row.userId ? profiles.get(row.userId) : undefined)),
    );
  }

  async findPublishedPost(postId: number): Promise<BlogPostResponse | null> {
    const row = await this.repository.findPublishedPost(postId);
    if (!row) return null;
    const [content, profiles] = await Promise.all([
      row.contentInline ?? (row.contentObjectKey ? this.contentReader.read(row.contentObjectKey) : null),
      this.fetchAuthorProfiles([row.userId]),
    ]);
    return this.presentRow(row, content, row.userId ? profiles.get(row.userId) : undefined);
  }

  async getAuthorProfileByHandle(identifier: string) {
    const clean = decodeURIComponent(identifier || "").trim();
    if (!clean) return null;
    if (/^\d+$/.test(clean)) {
      const id = Number(clean);
      if (Number.isSafeInteger(id) && id > 0) return this.getAuthorProfile(id);
    }
    if (this.resolveAuthorByHandle) {
      try {
        const resolved = await this.resolveAuthorByHandle(clean);
        if (resolved?.userId) return this.getAuthorProfile(resolved.userId, resolved);
      } catch {
        // Fall through
      }
    }
    if (clean.toLowerCase() === "lyraora") {
      return this.getAuthorProfile(1);
    }
    return null;
  }

  async getAuthorProfile(userId: number, knownProfile?: AuthorPublicProfile) {
    const [page, profiles] = await Promise.all([
      this.repository.listPublished({ page: 1, size: 50, category: "", tag: "", search: "", userId }),
      knownProfile ? Promise.resolve(new Map([[userId, knownProfile]])) : this.fetchAuthorProfiles([userId]),
    ]);
    const profile = profiles.get(userId);
    if (!profile && page.total === 0) return null;
    const posts = await Promise.all(
      page.records.map((row) => this.presentRow(row, null, profile)),
    );
    const pictureCount = posts.filter((p) => p.postType === "picture").length;
    const articleCount = posts.length - pictureCount;
    const totalViews = posts.reduce((sum, p) => sum + (Number(p.views) || 0), 0);
    return {
      userId,
      handle: profile?.handle || (userId === 1 ? "lyraora" : String(userId)),
      name: profile?.name || posts[0]?.author || "Lyraora",
      avatar: profile?.avatar ?? null,
      bio: profile?.bio ?? null,
      email: profile?.email ?? null,
      tier: profile?.tier ?? null,
      verified: Boolean(profile?.verified),
      stats: {
        totalPosts: page.total,
        pictureCount,
        articleCount,
        totalViews,
      },
      posts,
    };
  }

  private async signSingleUrl(url: string): Promise<string> {
    if (!this.signCoverUrl) return url;
    try {
      return await this.signCoverUrl(url);
    } catch {
      return url;
    }
  }

  private async presentRow(
    row: BlogPostRecord,
    rawContent: string | null = null,
    authorProfile?: AuthorPublicProfile,
  ): Promise<BlogPostResponse> {
    const sourceText = rawContent ?? row.contentInline ?? null;
    const rawImages = extractImagesFromMarkdown(sourceText);
    const captionText = extractPictureCaption(sourceText);
    const postType = detectPostType(sourceText, rawImages, captionText);

    const coverCandidate = row.coverImage?.trim() || rawImages[0] || null;
    const coverImage = coverCandidate ? await this.signSingleUrl(coverCandidate) : null;

    const images = postType === "picture" || rawImages.length > 0
      ? await Promise.all(
        (postType === "picture" ? rawImages : rawImages.slice(0, 1)).map((url) => this.signSingleUrl(url)),
      )
      : [];

    let content = rawContent;
    if (content && this.signContentUrls) {
      try {
        content = await this.signContentUrls(content);
      } catch {
        // Keep stored content if signing is unavailable.
      }
    }
    const authorName = authorProfile?.name || row.author;
    return toResponse(
      { ...row, author: authorName, coverImage },
      content,
      {
        postType,
        images,
        caption: postType === "picture" ? (captionText || row.summary || null) : null,
        authorHandle: authorProfile?.handle ?? (row.userId === 1 ? "lyraora" : null),
        authorAvatar: authorProfile?.avatar ?? null,
        authorVerified: Boolean(authorProfile?.verified),
      },
    );
  }

  async recordPublicView(input: {
    postId: number;
    ipAddress: string | null;
    userAgent: string | null;
  }): Promise<{ counted: boolean }> {
    const now = this.now();
    const nowText = now.toISOString();
    const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
    const identity = input.ipAddress ?? "unknown";
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`blog-view:${input.postId}:ip:${identity}`),
    );
    const dedupeKey = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0")).join("");
    const counted = await this.repository.recordPublicView({
      ...input,
      dedupeKey,
      eventId: crypto.randomUUID(),
      now: nowText,
      expiresAt,
    });
    return { counted };
  }

  countManagedPosts(userId: number): Promise<number> {
    return this.repository.countManagedPosts(userId);
  }

  async addCategory(body: unknown) {
    if (!body || typeof body !== "object") return null;
    const { id, name } = body as Record<string, unknown>;
    if (typeof id !== "string" || !/^[a-z][a-z0-9_-]{0,49}$/.test(id) || id === "all"
      || typeof name !== "string" || !name.trim() || name.trim().length > 50 || /[<>\x00-\x1f]/.test(name)) return null;
    const label = name.trim().normalize("NFC");
    return await this.repository.addCategory(id, label) ? { id, name: label } : false;
  }

  listCategories() {
    return this.repository.listCategories();
  }

  listTags(limit?: number) {
    return this.repository.listTags(limit);
  }

  cleanupExpiredViewDedup(now: string): Promise<void> {
    return this.repository.cleanupExpiredViewDedup(now);
  }
}
