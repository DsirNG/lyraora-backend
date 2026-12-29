export type DiagnosticSection = "messages" | "invocations" | "events";
export interface AdminConversationListQuery {
  userId: number | null;
  keyword: string;
  status: string | null;
  page: number;
  size: number;
}
export interface AdminConversationListPage {
  records: Record<string, unknown>[];
  total: number;
  page: number;
  size: number;
}
export interface DiagnosticQuery {
  section: DiagnosticSection;
  afterId: number;
  untilId: number | null;
  limit: number;
  pageOnly?: boolean;
}
export interface AdminConversationRepository {
  list(query: AdminConversationListQuery): Promise<AdminConversationListPage>;
  inspect(id: number, query: DiagnosticQuery): Promise<Record<string, unknown> | null>;
}
