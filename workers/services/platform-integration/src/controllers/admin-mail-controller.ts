import {
  apiError,
  projectedAdmin,
  adminObject,
  adminSuccess,
  adminReportQuery,
} from "@dinqor/worker-runtime";
import {
  MailSettingsError,
  type MailSettingsService,
} from "../services/mail-settings-service.js";
export async function handleAdminMailRequest(
  request: Request,
  service: MailSettingsService,
): Promise<Response | null> {
  const url = new URL(request.url),
    logs = url.pathname === "/api/admin/mail/logs" && request.method === "GET";
  if (
    !logs &&
    !(
      url.pathname === "/api/admin/mail" &&
      ["GET", "PUT"].includes(request.method)
    )
  )
    return null;
  const admin = projectedAdmin(request);
  if (admin instanceof Response) return admin;
  try {
    if (logs) {
      const query = adminReportQuery(url);
      if (query instanceof Response) return query;
      return adminSuccess(
        await service.logs(query.start, query.end, query.size, query.offset),
      );
    }
    if (request.method === "GET") return adminSuccess(await service.view());
    const value = await adminObject(request);
    if (value instanceof Response) return value;
    return adminSuccess(await service.save(value, admin));
  } catch (error) {
    return error instanceof MailSettingsError
      ? apiError(error.status, error.message)
      : apiError(503, "邮件管理暂不可用，请检查数据库迁移");
  }
}
