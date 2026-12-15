import type { RedisEnvironment } from "../redis.js";
import { readEphemeralJson, saveEphemeralJson } from "../redis.js";
import type { WechatLoginQrRepository } from "../interfaces/wechat-login-qr-repository.js";
import type { WechatCredentialService } from "../services/wechat-credential-service.js";

interface WechatLoginQrEnvironment extends RedisEnvironment {
  WECHAT_MINIAPP_APP_ID?: string;
  WECHAT_MINIAPP_APP_SECRET?: string;
  WECHAT_MINIAPP_LOGIN_PAGE?: string;
  WECHAT_MINIAPP_ENV_VERSION?: string;
  WECHAT_CREDENTIAL_ENCRYPTION_KEY?: string;
}
interface CachedAccessToken extends Record<string, unknown> {
  accessToken?: unknown;
  expiresAt?: unknown;
}
interface QrLogContext {
  traceId: string;
  page: string;
  envVersion?: string;
}
interface FailureDetails {
  status?: number;
  wechatCode?: number;
  errorName?: string;
  transportCode?: string;
  parseFailure?: string;
}

/** Creates WeChat QR images; failures are logged once with safe, request-correlated diagnostics. */
export class WechatLoginQrMapper implements WechatLoginQrRepository {
  constructor(
    private readonly env: WechatLoginQrEnvironment,
    private readonly credentials: WechatCredentialService,
    private readonly traceId?: string,
  ) {}

  async createLoginQr(ticket: string): Promise<string | null> {
    return this.createQr(ticket, this.env.WECHAT_MINIAPP_LOGIN_PAGE || "pages/scan-login/index");
  }
  async createPaymentQr(ticket: string): Promise<string | null> {
    return this.createQr(ticket, "pages/scan-payment/index");
  }
  async createPaymentScheme(ticket: string): Promise<string | null> {
    return this.createUrlScheme("pages/scan-payment/index", `ticket=${ticket}`);
  }
  async createTrialEntryQr(page = "pages/main/index"): Promise<string | null> {
    return this.createQr("entry=trial", page, false, { envVersion: "trial", width: 320 });
  }

  private async createQr(
    ticket: string,
    page: string,
    refreshToken = false,
    overrides?: { envVersion?: "develop" | "trial" | "release"; width?: number },
  ): Promise<string | null> {
    const context: QrLogContext = {
      traceId: this.traceId && /^[A-Za-z0-9_-]{1,128}$/.test(this.traceId) ? this.traceId : crypto.randomUUID(),
      page: /^[A-Za-z0-9_/-]{1,128}$/.test(page) ? page : "invalid_page",
    };
    let stage = "credential";
    let status: number | undefined;
    try {
      const credential = await this.credentials.resolve(
        this.env.WECHAT_MINIAPP_APP_ID, this.env.WECHAT_MINIAPP_APP_SECRET,
        this.env.WECHAT_CREDENTIAL_ENCRYPTION_KEY,
      );
      if (credential.kind !== "configured") {
        logQrFailure(context, stage, credential.reason ?? credential.kind);
        return null;
      }
      context.envVersion = overrides?.envVersion ?? credential.envVersion ?? "trial";
      const accessToken = await this.getAccessToken(credential.appId, credential.appSecret, context, refreshToken);
      if (!accessToken) return null;
      stage = "qr_request";
      const endpoint = new URL("https://api.weixin.qq.com/wxa/getwxacodeunlimit");
      endpoint.searchParams.set("access_token", accessToken);
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "image/png,image/jpeg,application/json" },
        body: JSON.stringify({
          scene: ticket,
          page,
          check_path: false,
          env_version: context.envVersion,
          ...(overrides?.width ? { width: overrides.width } : {}),
        }),
        signal: AbortSignal.timeout(10_000),
      });
      stage = "qr_response";
      status = response.status;
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (!response.ok || contentType.includes("json")) {
        const details = await wechatFailureDetails(response);
        if (!refreshToken && [40001, 40014, 42001].includes(details.wechatCode ?? 0)) {
          console.warn(JSON.stringify({ event: "wechat_qr_token_refresh", ...context, stage, ...details }));
          return this.createQr(ticket, page, true, overrides);
        }
        logQrFailure(context, stage, details.wechatCode !== undefined ? "wechat_rejected" : "http_or_response_error", details);
        return null;
      }
      const image = await readBoundedResponse(response, 1_048_576);
      const png = image.length >= 8 && image[0] === 0x89 && image[1] === 0x50
        && image[2] === 0x4e && image[3] === 0x47;
      const jpeg = image.length >= 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff;
      if (!png && !jpeg) {
        // Some upstream errors use text/plain instead of application/json.
        const wechatCode = parseWechatCode(image);
        if (!refreshToken && [40001, 40014, 42001].includes(wechatCode ?? 0)) {
          console.warn(JSON.stringify({ event: "wechat_qr_token_refresh", ...context, stage, status: response.status, wechatCode }));
          return this.createQr(ticket, page, true, overrides);
        }
        logQrFailure(context, stage, wechatCode !== undefined ? "wechat_rejected" : "invalid_image_signature",
          { status: response.status, wechatCode });
        return null;
      }
      if (image.byteLength < 100) {
        logQrFailure(context, stage, "image_too_small", { status: response.status });
        return null;
      }
      return `data:${jpeg ? "image/jpeg" : "image/png"};base64,${encodeBase64(image)}`;
    } catch (error) {
      logQrFailure(context, stage, failureReason(error), { status, ...errorMetadata(error) });
      return null;
    }
  }

  private async createUrlScheme(
    page: string,
    query: string,
    refreshToken = false,
  ): Promise<string | null> {
    const context: QrLogContext = {
      traceId: this.traceId && /^[A-Za-z0-9_-]{1,128}$/.test(this.traceId) ? this.traceId : crypto.randomUUID(),
      page: /^[A-Za-z0-9_/-]{1,128}$/.test(page) ? page : "invalid_page",
    };
    let stage = "credential";
    let status: number | undefined;
    try {
      const credential = await this.credentials.resolve(
        this.env.WECHAT_MINIAPP_APP_ID, this.env.WECHAT_MINIAPP_APP_SECRET,
        this.env.WECHAT_CREDENTIAL_ENCRYPTION_KEY,
      );
      if (credential.kind !== "configured") {
        logQrFailure(context, stage, credential.reason ?? credential.kind);
        return null;
      }
      context.envVersion = credential.envVersion ?? "release";
      const accessToken = await this.getAccessToken(credential.appId, credential.appSecret, context, refreshToken);
      if (!accessToken) return null;
      stage = "scheme_request";
      const endpoint = new URL("https://api.weixin.qq.com/wxa/generatescheme");
      endpoint.searchParams.set("access_token", accessToken);
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          jump_wxa: {
            path: page,
            query,
            env_version: context.envVersion,
          },
          is_expire: true,
          expire_type: 0,
          expire_time: Math.floor(Date.now() / 1000) + 600,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      stage = "scheme_response";
      status = response.status;
      if (!response.ok) {
        await logWechatFailure(context, stage, response);
        return null;
      }
      const bytes = await readBoundedResponse(response, 16_384);
      const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        logQrFailure(context, stage, "invalid_response", { status: response.status });
        return null;
      }
      const body = payload as Record<string, unknown>;
      const wechatCode = safeWechatCode(body.errcode);
      if (wechatCode !== undefined && wechatCode !== 0) {
        if (!refreshToken && [40001, 40014, 42001].includes(wechatCode)) {
          console.warn(JSON.stringify({ event: "wechat_scheme_token_refresh", ...context, stage, status: response.status, wechatCode }));
          return this.createUrlScheme(page, query, true);
        }
        logQrFailure(context, stage, "wechat_rejected", { status: response.status, wechatCode });
        return null;
      }
      if (typeof body.openlink !== "string" || !body.openlink.startsWith("weixin://")) {
        logQrFailure(context, stage, "invalid_scheme_response", { status: response.status, wechatCode });
        return null;
      }
      return body.openlink;
    } catch (error) {
      logQrFailure(context, stage, failureReason(error), { status, ...errorMetadata(error) });
      return null;
    }
  }

  private async getAccessToken(appId: string, appSecret: string, context: QrLogContext, refreshToken = false): Promise<string | null> {
    let stage = "access_token_cache_read";
    let status: number | undefined;
    try {
      if (!refreshToken) {
        const cached = await readEphemeralJson<CachedAccessToken>(this.env, "wechat-access-token", appId);
        if (typeof cached?.accessToken === "string" && typeof cached.expiresAt === "number"
          && cached.expiresAt > Date.now() + 60_000) return cached.accessToken;
      }
      stage = "access_token_request";
      const endpoint = new URL("https://api.weixin.qq.com/cgi-bin/token");
      endpoint.searchParams.set("grant_type", "client_credential");
      endpoint.searchParams.set("appid", appId);
      endpoint.searchParams.set("secret", appSecret);
      const response = await fetch(endpoint, { signal: AbortSignal.timeout(8_000) });
      stage = "access_token_response";
      status = response.status;
      if (!response.ok) { await logWechatFailure(context, stage, response); return null; }
      const bytes = await readBoundedResponse(response, 16_384);
      const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        logQrFailure(context, stage, "invalid_response", { status: response.status });
        return null;
      }
      const body = payload as Record<string, unknown>;
      const wechatCode = safeWechatCode(body.errcode);
      if (wechatCode !== undefined && wechatCode !== 0) {
        logQrFailure(context, stage, "wechat_rejected", { status: response.status, wechatCode });
        return null;
      }
      if (typeof body.access_token !== "string" || !body.access_token
        || !Number.isSafeInteger(body.expires_in) || Number(body.expires_in) <= 0) {
        logQrFailure(context, stage, "invalid_token_response", { status: response.status, wechatCode });
        return null;
      }
      const ttl = Math.max(60, Number(body.expires_in) - 300);
      stage = "access_token_cache_write";
      await saveEphemeralJson(this.env, "wechat-access-token", appId, {
        accessToken: body.access_token, expiresAt: Date.now() + ttl * 1000,
      }, ttl);
      return body.access_token;
    } catch (error) {
      logQrFailure(context, stage, failureReason(error), { status, ...errorMetadata(error) });
      return null;
    }
  }
}

class QrResponseError extends Error {
  constructor(readonly reason: "response_too_large" | "empty_response") { super(reason); }
}
async function readBoundedResponse(response: Response, maximumBytes: number): Promise<Uint8Array> {
  const length = response.headers.get("content-length");
  if (length && Number(length) > maximumBytes) {
    await response.body?.cancel();
    throw new QrResponseError("response_too_large");
  }
  if (!response.body) throw new QrResponseError("empty_response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > maximumBytes) {
        await reader.cancel();
        throw new QrResponseError("response_too_large");
      }
      chunks.push(result.value);
    }
  } finally { reader.releaseLock(); }
  if (!size) throw new QrResponseError("empty_response");
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

// Never log upstream errmsg, exception messages, URLs, response bodies, tickets or credentials.
function safeWechatCode(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}
function parseWechatCode(bytes: Uint8Array): number | undefined {
  try { return safeWechatCode(JSON.parse(new TextDecoder().decode(bytes))?.errcode); }
  catch { return undefined; } // Caller logs invalid_image_signature when no WeChat error code exists.
}
function errorMetadata(error: unknown): FailureDetails {
  const names = new Set(["Error", "TypeError", "SyntaxError", "AbortError", "TimeoutError", "OperationError", "DataError", "UpstashError"]);
  const transportCodes = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"]);
  const metadata: FailureDetails = {};
  if (error instanceof Error) metadata.errorName = names.has(error.name) ? error.name : "Error";
  let current = error;
  for (let depth = 0; current && typeof current === "object" && depth < 3; depth++) {
    const record = current as { code?: unknown; cause?: unknown };
    if (typeof record.code === "string" && transportCodes.has(record.code)) { metadata.transportCode = record.code; break; }
    current = record.cause;
  }
  return metadata;
}
function failureReason(error: unknown): string {
  if (error instanceof QrResponseError) return error.reason;
  if (error instanceof SyntaxError) return "invalid_json";
  if (error instanceof Error) {
    if (error.name === "TimeoutError") return "timeout";
    if (error.name === "AbortError") return "aborted";
    // Classify known operational failures without copying potentially sensitive exception text.
    if (/Upstash Redis is not configured/.test(error.message)) return "redis_not_configured";
    if (/no such (?:table|column)/i.test(error.message)) return "database_schema_missing";
    if (/WRONGPASS|NOAUTH|invalid.*(?:token|credential)/i.test(error.message)) return "authentication_failed";
  }
  return "request_failed";
}
function logQrFailure(context: QrLogContext, stage: string, reason: string, details: FailureDetails = {}) {
  console.warn(JSON.stringify({ event: "wechat_qr_failed", ...context, stage, reason, ...details }));
}
async function logWechatFailure(context: QrLogContext, stage: string, response: Response) {
  const details = await wechatFailureDetails(response);
  logQrFailure(context, stage, details.wechatCode !== undefined ? "wechat_rejected" : "http_or_response_error", details);
}
async function wechatFailureDetails(response: Response): Promise<FailureDetails> {
  let wechatCode: number | undefined;
  let parseFailure: string | undefined;
  try {
    const bytes = await readBoundedResponse(response, 8192);
    const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));
    wechatCode = safeWechatCode((payload as { errcode?: unknown } | null)?.errcode);
  } catch (error) { parseFailure = failureReason(error); }
  return { status: response.status, wechatCode, parseFailure };
}
