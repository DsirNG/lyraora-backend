export type ProjectDocumentState = "proposal" | "confirmed" | "locked";

export interface ProjectKnowledgeSummary {
  id: number;
  name: string;
}

export interface ProjectKnowledgeDocSummary {
  path: string;
  version: number;
  state: ProjectDocumentState;
  excerpt: string;
  updatedAt: string;
  sourceConversation: number;
  sourceTurn: number;
}

export interface ProjectKnowledgeDocDetail {
  path: string;
  version: number;
  state: ProjectDocumentState;
  content: string;
  createdAt: string;
  sourceConversation: number;
  sourceTurn: number;
}

export interface ProjectKnowledgeDocVersion {
  version: number;
  state: ProjectDocumentState;
  createdAt: string;
  sourceConversation: number;
  sourceTurn: number;
}

export interface ProjectKnowledgeFile {
  conversationId: number;
  conversationTitle: string;
  messageId: number;
  role: string;
  attachmentId: number;
  name: string;
  contentType: string;
  sizeBytes: number;
  createdAt: string;
}

export interface ProjectKnowledgeGallery {
  conversationId: number;
  conversationTitle: string;
  messageId: number;
  galleryId: string;
  title: string;
  itemCount: number;
}

export type ProjectDocumentMutationOutcome =
  | { status: "ok"; revision: ProjectKnowledgeDocDetail }
  | { status: "not_found" }
  | { status: "locked" }
  | { status: "version_conflict" };

export interface ProjectKnowledgeRepository {
  findOwnedProject(userId: number, projectId: number): Promise<ProjectKnowledgeSummary | null>;
  listLatestDocuments(projectId: number): Promise<ProjectKnowledgeDocSummary[]>;
  listProjectFiles(userId: number, projectId: number): Promise<ProjectKnowledgeFile[]>;
  listProjectGalleries(userId: number, projectId: number): Promise<ProjectKnowledgeGallery[]>;
  readDocument(projectId: number, path: string, version?: number): Promise<ProjectKnowledgeDocDetail | null>;
  listDocumentVersions(projectId: number, path: string): Promise<ProjectKnowledgeDocVersion[]>;
  saveDocumentRevision(input: {
    userId: number;
    projectId: number;
    path: string;
    expectedVersion: number;
    content: string;
    state: ProjectDocumentState;
    conversationId: number;
    requestId: string;
  }): Promise<ProjectDocumentMutationOutcome>;
  reviewDocumentRevision(input: {
    userId: number;
    projectId: number;
    path: string;
    expectedVersion: number;
    state: ProjectDocumentState;
    conversationId: number;
    requestId: string;
  }): Promise<ProjectDocumentMutationOutcome>;
}
