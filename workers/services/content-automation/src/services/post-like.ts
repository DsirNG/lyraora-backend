import type { PostLikes } from "../interfaces/post-like.js";

export class PostLikeService {
  constructor(private readonly likes: PostLikes) {}

  apply(postId: number, userId: number | null, method: string) {
    if (method !== "GET" && !userId) return "unauthorized";
    return this.likes.state(postId, userId, method === "GET" ? undefined : method === "PUT");
  }
}
