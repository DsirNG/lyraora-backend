export interface OperationsQuery {
  start: string;
  end: string;
  days: number;
  userId: number | null;
  page: number;
  size: number;
}
export interface AdminOperationsRepository {
  overview(query: OperationsQuery): Promise<Record<string, unknown>>;
  ledger(
    query: OperationsQuery,
  ): Promise<{ records: Record<string, unknown>[]; total: number }>;
  user(userId: number): Promise<Record<string, unknown> | null>;
  grant(
    operatorId: number,
    userId: number,
    amount: number,
    key: string,
    reason: string,
    direction?: "grant" | "deduct",
  ): Promise<"saved" | "conflict" | "insufficient">;
}
