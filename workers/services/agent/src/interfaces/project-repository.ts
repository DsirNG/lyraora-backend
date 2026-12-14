export type ProjectScope = { userId: number; conversationId: number; runVersion: number };
export type Project = { id: number; name: string };
export type Revision = {
  sourceBound?: number;
  conversationId?: number;
  turn?: number;
  path: string;
  version: number;
  state: "proposal" | "confirmed" | "locked";
  content: string;
};
export type HistoryFilter = {
  query?: string;
  conversationId?: number;
  beforeId?: number;
  messageId?: number;
  offset?: number;
};
export type HistoryExcerpt = {
  conversationId: number;
  title: string;
  messageId: number;
  role: string;
  excerpt: string;
  start: number;
  length: number;
};
export type ProjectFile = { conversationId: number; messageId: number; attachmentId: number; name: string; role: string };
export interface ProjectRepository {
  galleries(scope: ProjectScope): Promise<Record<string, unknown>[]>;
  evidence(scope: ProjectScope, work: string): Promise<HistoryExcerpt[]>;
  files(scope: ProjectScope, query: string, offset: number, messageId?: number, attachmentId?: number): Promise<ProjectFile[]>;
  media(scope: ProjectScope, query: string, position: number, offset: number, messageId?: number, attachmentId?: number): Promise<Record<string, unknown>[]>;
  history(scope: ProjectScope, filter: HistoryFilter): Promise<HistoryExcerpt[]>;
  current(scope: ProjectScope): Promise<Project | null>;
  list(userId: number, query: string, offset: number): Promise<Project[]>;
  bind(scope: ProjectScope, name: string, create: boolean): Promise<Project | null>;
  search(scope: ProjectScope, query: string, offset: number, historyPath?: string): Promise<Revision[]>;
  read(scope: ProjectScope, path: string, version?: number): Promise<Revision | null>;
  append(scope: ProjectScope, project: string, revision: Revision, key: string): Promise<boolean>;
}
