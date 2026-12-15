import { apiError } from "@dinqor/worker-runtime";
import type { AgentAuthService } from "../services/agent-auth-service.js";
import { AgentWebSettingsError, type AgentWebSettingsService } from "../services/agent-web-settings-service.js";

const success = (data: unknown) => Response.json(
  { code: 200, message: "success", data },
  { status: 200, headers: { "cache-control": "no-store" } },
);

async function readSettings(request: Request, maxBytes = 4096): Promise<unknown> {
  if (!request.body) throw new AgentWebSettingsError(400, "请求内容不能为空");
  const reader = request.body.getReader();
  let length = 0;
  let content = "";
  const decoder = new TextDecoder();
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > maxBytes) throw new AgentWebSettingsError(413, "请求内容过大");
      content += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(content + decoder.decode()) as unknown;
  } catch (error) {
    if (error instanceof AgentWebSettingsError) throw error;
    throw new AgentWebSettingsError(400, "请求内容格式不正确");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Admin-only write-only search credential pool and failover policy management. */
export async function handleAgentWebSettingsRequest(
  request: Request,
  service: AgentWebSettingsService,
  auth: AgentAuthService,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const isRoot = path === "/api/admin/agent-web-search";
  const isLegacyTest = path === "/api/admin/agent-web-search/test";
  const isKeysRoot = path === "/api/admin/agent-web-search/keys";
  const keyItemMatch = path.match(/^\/api\/admin\/agent-web-search\/keys\/([A-Za-z0-9_-]{1,64})$/);
  const keyTestMatch = path.match(/^\/api\/admin\/agent-web-search\/keys\/([A-Za-z0-9_-]{1,64})\/test$/);
  const keyConsoleSessionMatch = path.match(/^\/api\/admin\/agent-web-search\/keys\/([A-Za-z0-9_-]{1,64})\/console-session$/);

  if (!isRoot && !isLegacyTest && !isKeysRoot && !keyItemMatch && !keyTestMatch && !keyConsoleSessionMatch) return null;

  const admin = await auth.currentAdminUserId(request);
  if (admin instanceof Response) return admin;

  try {
    if (isLegacyTest) {
      return request.method === "POST"
        ? success(await service.probe(request.signal))
        : apiError(405, "请求方法不支持");
    }
    if (keyTestMatch) {
      return request.method === "POST"
        ? success(await service.probeKey(decodeURIComponent(keyTestMatch[1]!), request.signal))
        : apiError(405, "请求方法不支持");
    }
    if (keyConsoleSessionMatch) {
      return request.method === "POST"
        ? success(await service.authorizeConsoleSession(decodeURIComponent(keyConsoleSessionMatch[1]!), await readSettings(request, 32_768), admin))
        : apiError(405, "请求方法不支持");
    }
    if (isKeysRoot) {
      return request.method === "POST"
        ? success(await service.createKey(await readSettings(request), admin))
        : apiError(405, "请求方法不支持");
    }
    if (keyItemMatch) {
      const keyId = decodeURIComponent(keyItemMatch[1]!);
      if (request.method === "PUT") {
        return success(await service.updateKey(keyId, await readSettings(request), admin));
      }
      if (request.method === "DELETE") {
        return success(await service.deleteKey(keyId, admin));
      }
      return apiError(405, "请求方法不支持");
    }
    if (request.method === "GET") return success(await service.view());
    if (request.method === "PUT") return success(await service.save(await readSettings(request), admin));
    return apiError(405, "请求方法不支持");
  } catch (error) {
    if (error instanceof AgentWebSettingsError) return apiError(error.status, error.message);
    return apiError(503, "搜索配置服务暂不可用");
  }
}
