import { AgentAttachmentError } from "./agent-attachment-service.js";
import { readStorageJson, storageRequest, type StorageServiceEnvironment } from "../mappers/http-managed-storage-mapper.js";

/** Owns the admin operation allowlist and authenticated cross-service forwarding. */
export class AdminStorageService {
  constructor(private readonly env: StorageServiceEnvironment) {}

  async execute(path: string, method: string, search: string, body: string | undefined, actor: number, signal?: AbortSignal) {
    if (path === "status" && method === "GET") return { code: 200, message: "success", data: {
      configured: !!this.env.STORAGE_SERVICE_URL && !!this.env.STORAGE_SERVICE_TOKEN && !!this.env.STORAGE_ADMIN_TOKEN,
      enabled: this.env.STORAGE_SERVICE_ENABLED === "true",
    } };
    const allowed = method === "GET" ? /^(spaces|rules|files|audit|credentials|spaces\/[a-z0-9-]+\/objects|cloud-credentials)$/
      : method === "PUT" ? /^(spaces\/[a-z0-9-]+(\/directories)?|rules\/[a-z][a-z0-9.-]+|credentials\/[a-z0-9-]{1,48}|cloud-credentials\/[a-z0-9-]{1,48})$/
      : method === "POST" ? /^(spaces\/[a-z0-9-]+\/test|files\/[a-f0-9-]+\/(download|reconcile)|cloud-credentials\/import-spaces)$/
      : method === "DELETE" ? /^(files\/[a-f0-9-]+|spaces\/[a-z0-9-]+\/directories|cloud-credentials\/[a-z0-9-]{1,48})$/ : null;
    if (!allowed?.test(path)) throw new AgentAttachmentError("接口不存在", 404);
    const response = await storageRequest(this.env, "/v1/admin/" + path + search, {
      method, body, headers: { "content-type": "application/json", "x-admin-user-id": String(actor) },
    }, true, undefined, signal);
    return readStorageJson(response);
  }
}
