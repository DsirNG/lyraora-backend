import type { AdminReportQuery } from "@dinqor/worker-runtime";
export interface AdminReportRepository {
  report(query: AdminReportQuery): Promise<Record<string, unknown>>;
  generationTasks(query: AdminReportQuery): Promise<Record<string, unknown>>;
}
