import {
  apiError,
  projectedAdmin,
  adminReportQuery,
  adminSuccess,
} from "@dinqor/worker-runtime";
import type { AdminReportService } from "../services/admin-report-service.js";
export async function handleAdminReportRequest(
  request: Request,
  service: AdminReportService,
): Promise<Response | null> {
  if (
    request.method !== "GET" ||
    new URL(request.url).pathname !== "/api/admin/operations/agent"
  )
    return null;
  const admin = projectedAdmin(request);
  if (admin instanceof Response) return admin;
  const query = adminReportQuery(new URL(request.url));
  if (query instanceof Response) return query;
  try {
    const view = new URL(request.url).searchParams.get("view");
    return adminSuccess({
      ...(view === "generations" ? await service.generationTasks(query) : await service.report(query)),
      start: query.start,
      end: query.end,
      days: query.days,
      timezone: "UTC",
      generatedAt: new Date().toISOString(),
    });
  } catch {
    return apiError(503, "管理数据暂不可用，请检查服务及数据库迁移");
  }
}
