import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import {
  AuthenticatorError,
  type CreateAuthenticatorInput,
  type UpdateAuthenticatorInput,
} from "../interfaces/authenticator-repository.js";
import type { IdentityUser } from "../interfaces/identity-repository.js";
import type { AuthenticatorService } from "../services/authenticator-service.js";

const MAX_BODY_BYTES = 128 * 1024;

function noStore(response: Response): Response {
  response.headers.set("cache-control", "no-store");
  return response;
}

function noStoreSuccess(data: unknown): Response {
  return noStore(jsonResponse({ code: 200, message: "success", data }));
}

async function parseJsonObject(request: Request): Promise<Record<string, unknown>> {
  const raw = await request.text();
  if (!raw.trim()) {
    throw new AuthenticatorError(400, "请求内容为空");
  }
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AuthenticatorError(400, "请求体必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

function toCreateInput(raw: unknown): CreateAuthenticatorInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.otpauthUri !== undefined && typeof obj.otpauthUri !== "string") {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  if (obj.issuer !== undefined && typeof obj.issuer !== "string") {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  if (obj.accountName !== undefined && typeof obj.accountName !== "string") {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  if (obj.secret !== undefined && typeof obj.secret !== "string") {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  if (obj.algorithm !== undefined && typeof obj.algorithm !== "string") {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  if (obj.digits !== undefined && typeof obj.digits !== "number") {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  if (obj.period !== undefined && typeof obj.period !== "number") {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  if (obj.isPinned !== undefined && typeof obj.isPinned !== "boolean") {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  return {
    otpauthUri: obj.otpauthUri,
    issuer: obj.issuer,
    accountName: obj.accountName,
    secret: obj.secret,
    algorithm: obj.algorithm,
    digits: obj.digits,
    period: obj.period,
    isPinned: obj.isPinned,
  };
}

function toUpdateInput(obj: Record<string, unknown>): UpdateAuthenticatorInput {
  if (obj.issuer !== undefined && typeof obj.issuer !== "string") {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  if (obj.accountName !== undefined && typeof obj.accountName !== "string") {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  if (obj.secret !== undefined && typeof obj.secret !== "string") {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  if (obj.algorithm !== undefined && typeof obj.algorithm !== "string") {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  if (obj.digits !== undefined && typeof obj.digits !== "number") {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  if (obj.period !== undefined && typeof obj.period !== "number") {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  if (obj.isPinned !== undefined && typeof obj.isPinned !== "boolean") {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  if (obj.sortOrder !== undefined && typeof obj.sortOrder !== "number") {
    throw new AuthenticatorError(400, "请求格式不正确");
  }
  return {
    issuer: obj.issuer,
    accountName: obj.accountName,
    secret: obj.secret,
    algorithm: obj.algorithm,
    digits: obj.digits,
    period: obj.period,
    isPinned: obj.isPinned,
    sortOrder: obj.sortOrder,
  };
}

/** Handles authenticated `/api/authenticator/accounts*` endpoints with strict no-store caching. */
export async function handleAuthenticatorRequest(
  request: Request,
  service: AuthenticatorService,
  resolveUser: (request: Request) => Promise<IdentityUser | Response>,
): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith("/api/authenticator/")) return null;

  const user = await resolveUser(request);
  if (user instanceof Response) return noStore(user);

  try {
    if (pathname === "/api/authenticator/accounts" && request.method === "GET") {
      return noStoreSuccess(await service.listAccounts(user.id));
    }

    if (pathname === "/api/authenticator/accounts" && request.method === "POST") {
      const body = await parseJsonObject(request);
      return noStoreSuccess(await service.createAccount(user.id, toCreateInput(body)));
    }

    if (pathname === "/api/authenticator/accounts/import" && request.method === "POST") {
      const body = await parseJsonObject(request);
      if (!Array.isArray(body.items)) {
        throw new AuthenticatorError(400, "请求格式不正确");
      }
      const items = body.items.map((entry) => toCreateInput(entry));
      return noStoreSuccess(await service.importAccounts(user.id, items));
    }

    const exportMatch = /^\/api\/authenticator\/accounts\/([^/]+)\/export$/.exec(pathname);
    if (exportMatch && request.method === "POST") {
      const id = decodeURIComponent(exportMatch[1]!);
      return noStoreSuccess(await service.exportAccount(user.id, id));
    }

    const itemMatch = /^\/api\/authenticator\/accounts\/([^/]+)$/.exec(pathname);
    if (itemMatch && request.method === "PUT") {
      const id = decodeURIComponent(itemMatch[1]!);
      const body = await parseJsonObject(request);
      return noStoreSuccess(await service.updateAccount(user.id, id, toUpdateInput(body)));
    }

    if (itemMatch && request.method === "DELETE") {
      const id = decodeURIComponent(itemMatch[1]!);
      await service.deleteAccount(user.id, id);
      return noStoreSuccess({ deleted: true });
    }

    return noStore(apiError(404, "接口不存在"));
  } catch (error) {
    if (error instanceof AuthenticatorError) {
      return noStore(apiError(error.status, error.message));
    }
    return noStore(apiError(503, "2FA 验证器服务暂不可用"));
  }
}
