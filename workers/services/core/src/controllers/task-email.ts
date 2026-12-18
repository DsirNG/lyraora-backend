import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import { TaskEmailError, type TaskEmailService } from "../services/task-email.js";

export async function handleTaskEmail(request: Request, owner: { id: number; email: string | null },
  service: TaskEmailService, limit: (rules: { namespace: string; identifier: string; limit: number }[]) => Promise<Response | null>) {
  const ok = (data: unknown) => {
    const response = jsonResponse({ code: 200, message: "success", data });
    response.headers.set("cache-control", "no-store");
    return response;
  };
  try {
    if (request.method === "GET") return ok(await service.settings(owner));
    if (request.method !== "POST") return apiError(405, "Method not allowed");
    const raw = await request.text();
    if (raw.length > 2048) return apiError(413, "Payload too large");
    let body;
    try { body = JSON.parse(raw); } catch { return apiError(400, "Invalid JSON"); }
    if (!body || !["save", "code", "test"].includes(body.action)) return apiError(400, "Invalid action");
    const rules = [{ namespace: "task-mail-" + body.action, identifier: String(owner.id), limit: body.action === "save" ? 6 : 1 }];
    if (body.action === "code" && typeof body.customEmail === "string") {
      rules.push({ namespace: "task-mail-address", identifier: body.customEmail.trim().toLowerCase(), limit: 1 });
    }
    const limited = await limit(rules);
    return limited ?? ok(await service.update(owner, body));
  } catch (error) {
    if (error instanceof TaskEmailError) return apiError(error.status, error.message);
    throw error;
  }
}
