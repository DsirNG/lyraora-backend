import type { D1Binding } from "@dinqor/worker-runtime";
import type { PostLikes } from "../interfaces/post-like.js";

export class D1PostLikes implements PostLikes {
  constructor(private readonly db: D1Binding) {}

  async state(postId: number, userId: number | null, desired?: boolean) {
    const statements = [];
    if (desired !== undefined && userId !== null) {
      statements.push(this.db.prepare(desired
        ? `INSERT INTO blog_post_like(post_id,user_id)
           SELECT id, ? FROM blog_post WHERE id = ? AND status = 1
           ON CONFLICT(post_id,user_id) DO NOTHING`
        : `DELETE FROM blog_post_like WHERE user_id = ? AND post_id = ?
           AND EXISTS (SELECT 1 FROM blog_post WHERE id = blog_post_like.post_id AND status = 1)`
      ).bind(userId, postId));
    }
    statements.push(this.db.prepare(`
      SELECT p.user_id AS authorId, (SELECT COUNT(*) FROM blog_post_like WHERE post_id = p.id) AS total,
             EXISTS (SELECT 1 FROM blog_post_like WHERE post_id = p.id AND user_id = ?) AS liked
      FROM blog_post p WHERE p.id = ? AND p.status = 1
    `).bind(userId, postId));
    const row = (await this.db.batch(statements)).at(-1)?.results?.[0];
    return row ? { authorId: Number(row.authorId), count: Number(row.total), liked: Boolean(row.liked) } : null;
  }
}
