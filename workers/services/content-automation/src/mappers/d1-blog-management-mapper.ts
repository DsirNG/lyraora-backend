import type { D1Binding } from "@dinqor/worker-runtime";
import type {
  BodyChange, BlogManagementPage, BlogManagementRepository, BlogManagementStats, BlogPublishRhythm,
  ManagedBlogPost, ManagedPlatformSync, PlatformSyncLink,
} from "../interfaces/blog-management-repository.js";

type ManagedRow = Omit<ManagedBlogPost, "csdnSynced" | "juejinSynced" | "wechatMpSynced" | "platformSync"> & {
  tagsRaw: string | null;
  csdnSynced: number;
  juejinSynced: number;
  wechatMpSynced: number;
  publishRecords: string | null;
};

type PublishRecordRow = {
  id: number;
  platform: string;
  externalId: string | null;
  url: string | null;
  delivery?: string | null;
};

/** 历史记录没有 delivery 时按平台默认形态兜底。 */
const SYNC_KIND: Record<string, ManagedPlatformSync["kind"]> = {
  csdn: "published",
  juejin: "published",
  wechat_mp: "draft",
};

const selectPost = (includePrevious: boolean) => `SELECT p.body_version AS bodyVersion,
  ${includePrevious ? "p.previous_body_inline AS previousBodyInline, p.previous_body_key AS previousBodyKey," : ""}
  (p.idempotency_key LIKE 'wxpic:%') AS nativePicture,
  (SELECT r.status FROM blog_publish_record r WHERE r.task_id = -p.id AND r.user_id = p.user_id
    AND r.platform = 'wechat_mp') AS wechatMpStatus,
  p.id, p.title, p.summary, p.content_inline AS contentInline,
  p.content_object_key AS contentObjectKey, p.category_id AS category, c.name AS categoryName,
  p.cover_image AS coverImage, p.user_id AS userId, p.author, p.published_at AS date,
  p.published_at AS publishedAt, p.read_time AS readTime, p.tips, p.views, p.status,
  EXISTS(SELECT 1 FROM blog_publish_record r WHERE r.task_id = -p.id
    AND r.platform = 'csdn' AND r.status = 'SUCCEEDED') AS csdnSynced,
  EXISTS(SELECT 1 FROM blog_publish_record r WHERE r.task_id = -p.id
    AND r.platform = 'juejin' AND r.status = 'SUCCEEDED') AS juejinSynced,
  EXISTS(SELECT 1 FROM blog_publish_record r WHERE r.task_id = -p.id
    AND r.platform = 'wechat_mp' AND r.status = 'SUCCEEDED') AS wechatMpSynced,
  (SELECT json_group_array(json_object('id', r.id, 'platform', r.platform,
      'externalId', r.external_id, 'url', r.url, 'delivery', r.delivery))
     FROM blog_publish_record r WHERE r.task_id = -p.id AND r.status = 'SUCCEEDED') AS publishRecords,
  (SELECT GROUP_CONCAT(t.name, ',') FROM blog_post_tag pt JOIN blog_tag t ON t.id = pt.tag_id
    WHERE pt.post_id = p.id) AS tagsRaw
  FROM blog_post p LEFT JOIN blog_category c ON c.id = p.category_id`;

const SELECT = selectPost(false);

/** 同一平台只保留最新一条成功记录，避免历史记录把徽标撑成多条。 */
function platformSync(records: string | null): ManagedPlatformSync[] {
  let parsed: PublishRecordRow[];
  try {
    parsed = JSON.parse(records ?? "[]") as PublishRecordRow[];
  } catch {
    return [];
  }
  const latest = new Map<string, PublishRecordRow>();
  for (const record of parsed) {
    if (!record.externalId || typeof record.platform !== "string") continue;
    const previous = latest.get(record.platform);
    if (!previous || record.id > previous.id) latest.set(record.platform, record);
  }
  return [...latest.values()].map((record) => ({
    platform: record.platform as ManagedPlatformSync["platform"],
    externalId: record.externalId as string,
    url: record.url,
    kind: record.delivery === "draft" || record.delivery === "published"
      ? record.delivery
      : SYNC_KIND[record.platform] ?? null,
  }));
}

function map(row: ManagedRow): ManagedBlogPost {
  const { tagsRaw, publishRecords, ...post } = row;
  return {
    ...post,
    tags: tagsRaw ? tagsRaw.split(",") : [],
    csdnSynced: row.csdnSynced !== 0,
    juejinSynced: row.juejinSynced !== 0,
    wechatMpSynced: row.wechatMpSynced !== 0,
    platformSync: platformSync(publishRecords),
  };
}

export class D1BlogManagementMapper implements BlogManagementRepository {
  constructor(private readonly db: D1Binding) {}

  async saveWechatLink(userId: number, postId: number, externalId: string, url: string) {
    const result = await this.db.prepare(`UPDATE blog_publish_record
      SET url = ?, delivery = 'published', updated_at = ?
      WHERE user_id = ? AND task_id = ? AND platform = 'wechat_mp' AND status = 'SUCCEEDED' AND external_id = ?`)
      .bind(url, new Date().toISOString(), userId, -postId, externalId).run();
    return result.success && result.meta.changes === 1;
  }

  async categoryExists(categoryId: string): Promise<boolean> {
    const row = await this.db.prepare("SELECT 1 AS found FROM blog_category WHERE id = ?")
      .bind(categoryId).first<{ found: number }>();
    return row?.found === 1;
  }

  async findById(postId: number): Promise<ManagedBlogPost | null> {
    const row = await this.db.prepare(`${selectPost(true)} WHERE p.id = ?`).bind(postId).first<ManagedRow>();
    return row ? map(row) : null;
  }

  async findMine(userId: number, postId: number): Promise<ManagedBlogPost | null> {
    const row = await this.db.prepare(`${SELECT} WHERE p.id = ? AND p.user_id = ?`).bind(postId, userId).first<ManagedRow>();
    return row ? map(row) : null;
  }

  async listMine(userId: number, status: number | null, search: string, page: number, size: number): Promise<BlogManagementPage> {
    const predicates = ["p.user_id = ?"];
    const bindings: Array<string | number | null> = [userId];
    if (status === null) predicates.push("p.status IN (0, 1)");
    else { predicates.push("p.status = ?"); bindings.push(status); }
    if (search.trim()) {
      const needle = search.trim().slice(0, 200);
      predicates.push("(INSTR(LOWER(COALESCE(p.title, '')), LOWER(?)) > 0 OR INSTR(LOWER(COALESCE(p.summary, '')), LOWER(?)) > 0)");
      bindings.push(needle, needle);
    }
    const where = predicates.join(" AND ");
    const [count, rows] = await Promise.all([
      this.db.prepare(`SELECT COUNT(*) AS count FROM blog_post p WHERE ${where}`)
        .bind(...bindings).first<{ count: number }>(),
      this.db.prepare(`${SELECT} WHERE ${where}
        ORDER BY COALESCE(p.published_at, p.updated_at) DESC, p.id DESC LIMIT ? OFFSET ?`)
        .bind(...bindings, size, (page - 1) * size).all<ManagedRow>(),
    ]);
    const total = count?.count ?? 0;
    const pages = total === 0 ? 0 : Math.ceil(total / size);
    return { records: rows.results.map(map), total, current: page, size, pages, hasMore: page < pages };
  }

  async update(userId: number, postId: number, patch: Record<string, string | number | null>, tags?: string[],
    bodyChange?: BodyChange): Promise<boolean> {
    const columns: Record<string, string> = {
      title: "title", summary: "summary", categoryId: "category_id", coverImage: "cover_image",
      contentInline: "content_inline", contentObjectKey: "content_object_key", readTime: "read_time",
    };
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    for (const [field, column] of Object.entries(columns)) {
      if (!(field in patch)) continue;
      sets.push(`${column} = ?`);
      values.push(patch[field]);
    }
    // SQLite evaluates every RHS against the old row. Snapshot and body swap are one CAS.
    if (bodyChange) {
      sets.push("body_version = ?", `previous_body_inline = ${bodyChange.keepPrevious ? "content_inline" : "NULL"}`,
        `previous_body_key = ${bodyChange.keepPrevious ? "content_object_key" : "NULL"}`);
      values.push(bodyChange.next);
    }
    sets.push("updated_at = ?");
    values.push(new Date().toISOString(), postId, userId);
    if (bodyChange) values.push(bodyChange.expected);
    const statements = [this.db.prepare(`UPDATE blog_post SET ${sets.join(", ")} WHERE id = ? AND user_id = ?${bodyChange ? " AND body_version = ?" : ""}`)
      .bind(...values)];
    if (tags !== undefined) {
      // A failed compare-and-swap is not a SQL error. Guard *every* later statement in the batch.
      const guard = `EXISTS (SELECT 1 FROM blog_post WHERE id = ? AND user_id = ?${bodyChange ? " AND body_version = ?" : ""})`;
      const scope = bodyChange ? [postId, userId, bodyChange.next] : [postId, userId];
      statements.push(this.db.prepare(`DELETE FROM blog_post_tag WHERE post_id = ? AND ${guard}`).bind(postId, ...scope));
      for (const name of tags) {
        statements.push(this.db.prepare(`INSERT OR IGNORE INTO blog_tag(name) SELECT ? WHERE ${guard}`).bind(name, ...scope));
        statements.push(this.db.prepare(`INSERT OR IGNORE INTO blog_post_tag(post_id, tag_id)
          SELECT ?, id FROM blog_tag WHERE name = ? AND ${guard}`).bind(postId, name, ...scope));
      }
    }
    const results = await this.db.batch(statements);
    return results[0]?.meta.changes === 1;
  }

  async updateStatus(userId: number, postId: number, status: number, publishedAt: string | null): Promise<boolean> {
    const result = await this.db.prepare(`UPDATE blog_post SET status = ?,
      published_at = CASE WHEN ? IS NOT NULL THEN COALESCE(published_at, ?) ELSE published_at END,
      updated_at = ? WHERE id = ? AND user_id = ?`)
      .bind(status, publishedAt, publishedAt, new Date().toISOString(), postId, userId).run();
    return result.meta.changes === 1;
  }

  async moveToTrash(userId: number, postId: number): Promise<boolean> {
    const result = await this.db.prepare("UPDATE blog_post SET status = -1, updated_at = ? WHERE id = ? AND user_id = ?")
      .bind(new Date().toISOString(), postId, userId).run();
    return result.meta.changes === 1;
  }

  async permanentlyDelete(userId: number, postId: number): Promise<boolean> {
    const result = await this.db.batch([
      this.db.prepare("DELETE FROM blog_post_view WHERE post_id = ?").bind(postId),
      this.db.prepare("DELETE FROM blog_post_tag WHERE post_id = ?").bind(postId),
      this.db.prepare("DELETE FROM blog_publish_record WHERE task_id = ? AND user_id = ?").bind(-postId, userId),
      this.db.prepare("DELETE FROM blog_post WHERE id = ? AND user_id = ? AND status = -1").bind(postId, userId),
    ]);
    return result[3]?.meta.changes === 1;
  }

  async publishedPostId(userId: number, requestId: string): Promise<number | null> {
    const row = await this.db.prepare("SELECT id FROM blog_post WHERE user_id = ? AND idempotency_key = ?")
      .bind(userId, requestId).first<{ id: number }>();
    return row?.id ?? null;
  }

  async publishRhythm(userId: number, today: string): Promise<BlogPublishRhythm> {
    const start = new Date(`${today}T00:00:00.000Z`);
    start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
    const weekStart = start.toISOString().slice(0, 10);
    const weekEnd = new Date(start.getTime() + 6 * 86_400_000).toISOString().slice(0, 10);
    const result = await this.db.prepare(`SELECT published_at AS date, COUNT(*) AS count FROM blog_post
      WHERE user_id = ? AND status = 1 AND published_at BETWEEN ? AND ? GROUP BY published_at`)
      .bind(userId, weekStart, weekEnd).all<{ date: string; count: number }>();
    const counts = new Map(result.results.map((row) => [row.date, row.count]));
    const days = Array.from({ length: 7 }, (_, index) => {
      const date = new Date(start.getTime() + index * 86_400_000).toISOString().slice(0, 10);
      return { date, count: counts.get(date) ?? 0 };
    });
    const total = days.reduce((sum, item) => sum + item.count, 0);
    return { weekStart, dailyAverage: Math.round(total / 7 * 10) / 10, days };
  }

  async linkPlatformSync(userId: number, postId: number, link: PlatformSyncLink, now: string): Promise<boolean> {
    // 与真实同步共用同一条 (task_id, platform) 记录：回填即覆盖为成功态，
    // 之后再走真实同步时 claimAttempt 的 SUCCEEDED 守卫仍会拦住重复投递（force 除外）。
    const result = await this.db.prepare(`
      INSERT INTO blog_publish_record
        (task_id, user_id, platform, status, external_id, url, delivery, attempts,
         error_code, error_message, attempt_token, lease_until, published_at, created_at, updated_at)
      SELECT ?, ?, ?, 'SUCCEEDED', ?, ?, ?, 0, NULL, NULL, NULL, NULL, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM blog_post WHERE id = ? AND user_id = ? AND status IN (0,1))
      ON CONFLICT(task_id, platform) DO UPDATE SET
        status = 'SUCCEEDED', external_id = excluded.external_id, url = excluded.url,
        delivery = excluded.delivery, error_code = NULL, error_message = NULL,
        attempt_token = NULL, lease_until = NULL,
        published_at = excluded.published_at, updated_at = excluded.updated_at
       WHERE blog_publish_record.user_id = excluded.user_id
         AND blog_publish_record.status <> 'PENDING'
         AND (blog_publish_record.status <> 'SUCCEEDED' OR blog_publish_record.external_id = excluded.external_id)
         AND (COALESCE(blog_publish_record.delivery, '') <> 'published' OR excluded.delivery = 'published')
    `).bind(-postId, userId, link.platform, link.externalId, link.url, link.delivery,
      now, now, now, postId, userId).run();
    return result.meta.changes === 1;
  }

  async syncedExternalIds(userId: number, platform: "csdn" | "juejin" | "wechat_mp"): Promise<Map<string, number>> {
    const result = await this.db.prepare(`SELECT external_id AS externalId, task_id AS taskId
      FROM blog_publish_record
      WHERE user_id = ? AND platform = ? AND status = 'SUCCEEDED'
      ORDER BY id DESC`).bind(userId, platform).all<{ externalId: string | null; taskId: number }>();
    const map = new Map<string, number>();
    for (const row of result.results ?? []) {
      if (!row.externalId || map.has(row.externalId)) continue;
      // 账本用负的文章 id 记录任务，还原成文章 id。
      const postId = -row.taskId;
      if (Number.isSafeInteger(postId) && postId > 0) map.set(row.externalId, postId);
    }
    return map;
  }

  async manageStats(userId: number, today: string): Promise<BlogManagementStats> {
    const start = new Date(`${today}T00:00:00.000Z`);
    start.setUTCDate(start.getUTCDate() - 6);
    const startDate = start.toISOString().slice(0, 10);
    const endExclusive = new Date(`${today}T00:00:00.000Z`);
    endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);
    const [counts, views] = await Promise.all([
      this.db.prepare(`SELECT
      SUM(CASE WHEN status IN (0, 1) THEN 1 ELSE 0 END) AS totalArticles,
      SUM(CASE WHEN status = 0 THEN 1 ELSE 0 END) AS drafts,
      SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END) AS published,
      SUM(CASE WHEN status = -1 THEN 1 ELSE 0 END) AS trashed,
      SUM(CASE WHEN status = 1 AND published_at BETWEEN ? AND ? THEN 1 ELSE 0 END) AS recentPublished
      FROM blog_post WHERE user_id = ?`).bind(startDate, today, userId).first<{
        totalArticles: number | null; drafts: number | null; published: number | null;
        trashed: number | null; recentPublished: number | null;
      }>(),
      this.db.prepare(`SELECT substr(v.created_at, 1, 10) AS date, COUNT(*) AS views
      FROM blog_post_view v JOIN blog_post p ON p.id = v.post_id
      WHERE p.user_id = ? AND v.created_at >= ? AND v.created_at < ?
      GROUP BY substr(v.created_at, 1, 10) ORDER BY date`)
      .bind(userId, `${startDate}T00:00:00.000Z`, endExclusive.toISOString()).all<{ date: string; views: number }>(),
    ]);
    const byDate = new Map(views.results.map((row) => [row.date, row.views]));
    const dailyViews = Array.from({ length: 7 }, (_, index) => {
      const date = new Date(start.getTime() + index * 86_400_000).toISOString().slice(0, 10);
      return { date, views: byDate.get(date) ?? 0 };
    });
    const recentViews = dailyViews.reduce((sum, item) => sum + item.views, 0);
    const recentPublished = counts?.recentPublished ?? 0;
    return {
      totalArticles: counts?.totalArticles ?? 0, drafts: counts?.drafts ?? 0,
      published: counts?.published ?? 0, trashed: counts?.trashed ?? 0,
      recentViews, recentPublished,
      averageViews: recentPublished === 0 ? 0 : Math.round(recentViews / recentPublished * 10) / 10,
      dailyViews,
    };
  }
}
