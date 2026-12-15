export type DiagnosticSection = "messages" | "invocations" | "events";
export interface DiagnosticQuery {
  section: DiagnosticSection;
  afterId: number;
  untilId: number | null;
  limit: number;
  pageOnly?: boolean;
}
export interface AdminConversationRepository {
  inspect(id: number, query: DiagnosticQuery): Promise<Record<string, unknown> | null>;
}
