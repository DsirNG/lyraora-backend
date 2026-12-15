import type { AdminReportQuery } from "@dinqor/worker-runtime";
import type { AdminReportRepository } from "../interfaces/admin-report-repository.js";
export class AdminReportService {
  constructor(private readonly repository: AdminReportRepository) {}
  report(query: AdminReportQuery) {
    return this.repository.report(query);
  }
  generationTasks(query: AdminReportQuery) {
    return this.repository.generationTasks(query);
  }
}
