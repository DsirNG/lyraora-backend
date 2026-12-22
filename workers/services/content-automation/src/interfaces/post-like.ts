export interface PostLikes {
  state(postId: number, userId: number | null, desired?: boolean):
    Promise<{ count: number; liked: boolean } | null>;
}
