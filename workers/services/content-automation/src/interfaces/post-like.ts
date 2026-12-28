export interface PostLikes {
  state(postId: number, userId: number | null, desired?: boolean):
    Promise<{ authorId: number; count: number; liked: boolean } | null>;
}
