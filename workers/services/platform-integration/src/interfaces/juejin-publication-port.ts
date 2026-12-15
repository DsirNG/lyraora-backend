import type { PlatformArticlePage } from "./platform-article-page.js";

export interface JuejinTagCandidate {
  id: string;
  name: string;
}

export interface JuejinDraftInput {
  title: string;
  briefContent: string;
  markdownContent: string;
  categoryId: string;
  tagIds: string[];
  coverImage: string;
}

export interface JuejinPublicationPort {
  searchTags(keyword: string, limit: number): Promise<JuejinTagCandidate[]>;
  createDraft(credential: Record<string, string>, input: JuejinDraftInput): Promise<string>;
  /** Overwrites an existing draft in place so a re-sync does not leave a second copy behind. */
  updateDraft(credential: Record<string, string>, draftId: string, input: JuejinDraftInput): Promise<void>;
  publishDraft(credential: Record<string, string>, draftId: string): Promise<string>;
  /**
   * Removes a synced article; an already-absent one is not an error.
   *
   * <p>Drafts and published articles live in separate Juejin namespaces and are addressed by
   * different ids, so the recorded delivery decides the endpoint. Calling the published delete
   * with a draft id reports success while leaving the draft in place.</p>
   */
  removeArticle(
    credential: Record<string, string>,
    articleId: string,
    kind: "published" | "draft",
  ): Promise<void>;
  /** Lists the account's own articles so the console can browse them without leaving this site. */
  listArticles(
    credential: Record<string, string>,
    kind: "published" | "draft",
    cursor: string,
    size: number,
  ): Promise<PlatformArticlePage>;
}
