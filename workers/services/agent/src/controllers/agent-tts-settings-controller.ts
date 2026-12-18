import { apiError } from "@dinqor/worker-runtime";
import type { AgentAuthService } from "../services/agent-auth-service.js";
import { AgentTtsSettingsError, type AgentTtsSettingsService } from "../services/agent-tts-settings-service.js";

const success = (data: unknown) => Response.json(
  { code: 200, message: "success", data },
  { status: 200, headers: { "cache-control": "no-store" } },
);

async function readSettings(request: Request, maxBytes = 4096): Promise<unknown> {
  if (!request.body) throw new AgentTtsSettingsError(400, "请求内容不能为空");
  const reader = request.body.getReader();
  let length = 0;
  let content = "";
  const decoder = new TextDecoder();
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > maxBytes) throw new AgentTtsSettingsError(413, "请求内容过大");
      content += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(content + decoder.decode()) as unknown;
  } catch (error) {
    if (error instanceof AgentTtsSettingsError) throw error;
    throw new AgentTtsSettingsError(400, "请求内容格式不正确");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Admin-only write-only Azure Speech key and voice quota policy management. */
export async function handleAgentTtsSettingsRequest(
  request: Request,
  service: AgentTtsSettingsService,
  auth: AgentAuthService,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path !== "/api/admin/agent-voice") return null;

  const admin = await auth.currentAdminUserId(request);
  if (admin instanceof Response) return admin;

  try {
    if (request.method === "GET") return success(await service.view());
    if (request.method === "PUT") return success(await service.save(await readSettings(request), admin));
    return apiError(405, "请求方法不支持");
  } catch (error) {
    if (error instanceof AgentTtsSettingsError) return apiError(error.status, error.message);
    return apiError(503, "语音配置服务暂不可用");
  }
}
