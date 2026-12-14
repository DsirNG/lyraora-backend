export type Sample = {
  occurredAt: string; service: string; method: string; route: string; status: number; latencyMs: number; traceId: string;
};
export type Filter = {
  since: string; page: number; size: number; service?: string; statusGroup?: string; level?: string; keyword?: string;
};
export interface LogStore {
  save(batch: string, entries: Sample[], minute: number): Promise<number>;
  read(query: Filter, day: number): Promise<{records: (Sample & {id: number})[]; summary: Record<string, number>; total: number} | null>;
  clear(before?: string): Promise<number>;
}
