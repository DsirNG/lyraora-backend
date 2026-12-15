import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import type { AgentAuthService } from "../services/agent-auth-service.js";
import { AgentAttachmentError } from "../services/agent-attachment-service.js";
import { AdminStorageService } from "../services/admin-storage-service.js";
import type { StorageServiceEnvironment } from "../mappers/http-managed-storage-mapper.js";

/** Explicit allowlist; browser credentials never reach the domestic service. */
export async function handleAdminStorageRequest(request: Request, env: StorageServiceEnvironment, auth: AgentAuthService): Promise<Response | null> {
  const url = new URL(request.url);
  const cloud = url.pathname === "/api/admin/cloud-credentials" || url.pathname.startsWith("/api/admin/cloud-credentials/");
  if (!cloud && !url.pathname.startsWith("/api/admin/storage/")) return null;
  const actor = await auth.currentAdminUserId(request);
  if (actor instanceof Response) return actor;
  const path = cloud ? "cloud-credentials" + url.pathname.slice("/api/admin/cloud-credentials".length) : url.pathname.slice("/api/admin/storage/".length);
  try {
    let body: string | undefined;
    if (request.method === "PUT") {
      const reader = request.body?.getReader(); const chunks: Uint8Array[] = []; let size = 0;
      if (!reader) return apiError(400, "请求内容为空");
      try { for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength;
        if (size > 64 * 1024) return apiError(413, "请求内容过大"); chunks.push(part.value); }
      } finally { await reader.cancel().catch(() => {}); }
      const bytes = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      body = new TextDecoder().decode(bytes);
    }
    return jsonResponse(await new AdminStorageService(env).execute(path, request.method, url.search, body, actor, request.signal));
  } catch (error) {
    if (error instanceof AgentAttachmentError) return apiError(error.status, error.message);
    return apiError(503, "存储服务暂不可用");
  }
}
