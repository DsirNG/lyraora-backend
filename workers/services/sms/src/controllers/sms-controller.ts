import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import { isSmsServiceCode, SMS_PROVIDERS, SMS_VERIFICATION_TYPES, type SmsProviderName } from "../interfaces/sms.js";
import { SmsError } from "../services/sms-error.js";
import type { SmsService } from "../services/sms-service.js";

const MAX_BODY_BYTES = 64 * 1024;
const USER_ID = /^[1-9]\d{0,17}$/;
const ACTIVATION_ID = /^[A-Za-z0-9_-]{1,64}$/;

function success(data: unknown): Response {
  return jsonResponse({ code: 200, message: "success", data });
}

function userIdFromHeader(request: Request): number | null {
  const raw = request.headers.get("x-user-id")?.trim() ?? "";
  if (!USER_ID.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

async function readBody(request: Request): Promise<Record<string, unknown> | Response> {
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
    return apiError(413, "请求内容过大");
  }
  if (!request.body) return {};
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return apiError(413, "请求内容过大");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (size === 0) return {};
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : apiError(400, "请求内容格式不正确");
  } catch {
    return apiError(400, "请求内容格式不正确");
  }
}

function parseActivationId(raw: string): string | null {
  let id: string;
  try {
    id = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return ACTIVATION_ID.test(id) ? id : null;
}

function parseProviderQuery(url: URL): SmsProviderName {
  const raw = url.searchParams.get("provider");
  if (!raw) return "herosms";
  if ((SMS_PROVIDERS as readonly string[]).includes(raw)) return raw as SmsProviderName;
  throw new SmsError(400, "接码参数不正确");
}

function parseListQuery(url: URL): { status?: number; limit?: number; provider?: SmsProviderName } {
  const result: { status?: number; limit?: number; provider?: SmsProviderName } = {};
  const status = url.searchParams.get("status");
  if (status) {
    const value = Number(status);
    if (!Number.isInteger(value) || value < 0) throw new SmsError(400, "接码参数不正确");
    result.status = value;
  }
  const limit = url.searchParams.get("limit");
  if (limit) {
    const value = Number(limit);
    if (!Number.isInteger(value) || value < 1 || value > 100) throw new SmsError(400, "接码参数不正确");
    result.limit = value;
  }
  if (url.searchParams.get("provider")) result.provider = parseProviderQuery(url);
  return result;
}

function parseOffersQuery(url: URL): {
  verificationType?: string;
  services?: string[];
  countries?: number[];
  provider: SmsProviderName;
} {
  const verificationType = url.searchParams.get("verificationType") ?? undefined;
  if (verificationType && !(SMS_VERIFICATION_TYPES as readonly string[]).includes(verificationType)) {
    throw new SmsError(400, "接码参数不正确");
  }
  const provider = parseProviderQuery(url);
  const servicesRaw = url.searchParams.get("services");
  let services: string[] | undefined;
  if (servicesRaw) {
    services = servicesRaw.split(",").map((item) => item.trim()).filter(Boolean);
    if (services.length === 0 || services.length > 20 || services.some((item) => !isSmsServiceCode(provider, item))) {
      throw new SmsError(400, "接码参数不正确");
    }
  }
  const countriesRaw = url.searchParams.get("countries");
  let countries: number[] | undefined;
  if (countriesRaw) {
    const parts = countriesRaw.split(",").map((item) => item.trim()).filter(Boolean);
    countries = parts.map((item) => Number(item));
    if (
      countries.length === 0 ||
      countries.length > 50 ||
      countries.some((value, index) => !/^\d{1,3}$/.test(parts[index]) || !Number.isInteger(value) || value < 0 || value > 999)
    ) {
      throw new SmsError(400, "接码参数不正确");
    }
  }
  return {
    ...(verificationType ? { verificationType } : {}),
    ...(services ? { services } : {}),
    ...(countries ? { countries } : {}),
    provider,
  };
}

function parseOtpQuery(url: URL): { page?: number; size?: number } {
  const query: { page?: number; size?: number } = {};
  for (const key of ["page", "size"] as const) {
    const raw = url.searchParams.get(key);
    if (!raw) continue;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1 || value > 100) throw new SmsError(400, "接码参数不正确");
    query[key] = value;
  }
  return query;
}

async function routeScoped(
  request: Request,
  url: URL,
  suffix: string,
  service: SmsService,
  scope: "user" | "internal",
): Promise<Response> {
  const method = request.method;
  const needsBody = method !== "GET" && method !== "DELETE" && method !== "HEAD";
  const body = needsBody ? await readBody(request) : {};
  if (body instanceof Response) return body;

  let userId: number | null;
  if (scope === "user") {
    userId = userIdFromHeader(request);
    if (userId === null) return apiError(401, "未登录或登录已过期");
  } else {
    const raw = method === "GET" || method === "DELETE"
      ? url.searchParams.get("userId")
      : body.userId;
    if (typeof raw === "number") {
      userId = Number.isSafeInteger(raw) && raw >= 1 ? raw : null;
    } else if (typeof raw === "string" && USER_ID.test(raw)) {
      userId = Number(raw);
    } else {
      userId = null;
    }
    if (userId === null) return apiError(400, "用户参数非法");
  }

  if (method === "GET" && suffix === "/config") {
    return success(service.config());
  }
  if (method === "GET" && suffix === "/offers") {
    const query = parseOffersQuery(url);
    return success(await service.offers(query.verificationType, {
      ...(query.services ? { services: query.services } : {}),
      ...(query.countries ? { countries: query.countries } : {}),
    }, query.provider));
  }
  if (method === "GET" && suffix === "/services") {
    return success(await service.services(parseProviderQuery(url)));
  }
  if (method === "GET" && suffix === "/countries") {
    return success(await service.countries(parseProviderQuery(url)));
  }
  if (scope === "internal" && method === "GET" && suffix === "/balance") {
    return success({ balance: await service.balance(parseProviderQuery(url)) });
  }
  if (suffix === "/activations") {
    if (method === "POST") return success({ data: await service.buy(userId, body) });
    if (method === "GET") return success({ data: await service.list(userId, parseListQuery(url)) });
    return apiError(405, "Method not allowed");
  }
  const single = suffix.match(/^\/activations\/([^/]+)$/);
  if (single) {
    const id = parseActivationId(single[1]);
    if (!id) return apiError(400, "接码参数不正确");
    if (method === "GET") {
      const refresh = url.searchParams.get("refresh") !== "false";
      return success(await service.get(userId, id, { refresh }));
    }
    if (method === "DELETE") return success(await service.cancel(userId, id));
    return apiError(405, "Method not allowed");
  }
  const action = suffix.match(/^\/activations\/([^/]+)\/(finish|cancel|replace|reactivate|prolong|resend)$/);
  if (action) {
    if (method !== "POST") return apiError(405, "Method not allowed");
    const id = parseActivationId(action[1]);
    if (!id) return apiError(400, "接码参数不正确");
    switch (action[2]) {
      case "finish":
        return success(await service.finish(userId, id));
      case "cancel":
        return success(await service.cancel(userId, id));
      case "replace":
        return success(await service.replace(userId, id));
      case "reactivate":
        return success(await service.reactivate(userId, id, body));
      case "prolong":
        return success(await service.prolong(userId, id, body));
      case "resend":
        return success(await service.requestAnotherSms(userId, id));
      default:
        return apiError(404, "接口不存在");
    }
  }
  const readAction = suffix.match(/^\/activations\/([^/]+)\/(reactivate\/options|prolong\/options|prolong\/history|otp)$/);
  if (readAction) {
    if (method !== "GET") return apiError(405, "Method not allowed");
    const id = parseActivationId(readAction[1]);
    if (!id) return apiError(400, "接码参数不正确");
    switch (readAction[2]) {
      case "reactivate/options":
        return success(await service.reactivateOptions(userId, id));
      case "prolong/options":
        return success(await service.prolongOptions(userId, id));
      case "prolong/history":
        return success({ data: await service.prolongHistory(userId, id) });
      case "otp":
        return success(await service.otps(userId, id, parseOtpQuery(url)));
      default:
        return apiError(404, "接口不存在");
    }
  }
  return apiError(404, "接口不存在");
}

export async function handleSmsRequest(request: Request, service: SmsService): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === "/api/admin/sms/provider-test") {
    if (request.method !== "POST") return apiError(405, "Method not allowed");
    if ((request.headers.get("x-user-role") || "").toUpperCase() !== "ADMIN") {
      return apiError(403, "仅管理员可操作");
    }
    const body = await readBody(request);
    if (body instanceof Response) return body;
    try {
      const raw = typeof body.provider === "string" ? body.provider : "herosms";
      if (!(SMS_PROVIDERS as readonly string[]).includes(raw)) throw new SmsError(400, "接码参数不正确");
      return success(await service.testProvider(raw as SmsProviderName));
    } catch (error) {
      if (error instanceof SmsError) return apiError(error.status, error.message, error.data ?? null);
      return apiError(503, "短信接码服务暂不可用");
    }
  }
  const isUser = path === "/api/sms" || path.startsWith("/api/sms/");
  const isInternal = path === "/internal/sms" || path.startsWith("/internal/sms/");
  if (!isUser && !isInternal) return null;
  const suffix = isUser ? path.slice("/api/sms".length) : path.slice("/internal/sms".length);
  try {
    return await routeScoped(request, url, suffix, service, isUser ? "user" : "internal");
  } catch (error) {
    if (error instanceof SmsError) return apiError(error.status, error.message, error.data ?? null);
    console.error("sms.request_failed", {
      path,
      method: request.method,
      error: error instanceof Error ? error.message.slice(0, 200) : "unknown error",
    });
    return apiError(503, "短信接码服务暂不可用");
  }
}
