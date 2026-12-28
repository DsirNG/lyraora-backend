import { publicPostOffsets } from "./public-post-counts.js";
import type { PostLikes } from "../interfaces/post-like.js";

export class PostLikeService {
  constructor(private readonly likes: PostLikes) {}

  async apply(postId: number, userId: number | null, method: string) {
    if (method !== "GET" && !userId) return "unauthorized";
    const state = await this.likes.state(postId, userId, method === "GET" ? undefined : method === "PUT");
    if (!state) return null;
    return { count: state.count + publicPostOffsets(postId, state.authorId).likes, liked: state.liked };
  }
}
