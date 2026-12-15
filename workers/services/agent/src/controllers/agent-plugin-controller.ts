import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import { AgentPluginError, type AgentPluginService } from "../services/agent-plugin-service.js";

type UserResolver = () => Promise<number | Response>;
const MAX_BODY_BYTES = 8 * 1024;
const MAX_OAUTH_PARAM_CHARS = 2048;
const PLUGIN_KEY = /^[a-z][a-z0-9_]{1,39}$/;

function success(data: unknown): Response {
  return jsonResponse({ code: 200, message: "success", data });
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | Response> {
  const contentLength = request.headers.get("content-length");
  if (contentLength && Number(contentLength) > MAX_BODY_BYTES) return apiError(413, "请求内容过大");
  let text: string;
  try {
    text = await request.text();
  } catch {
    return apiError(400, "请求内容格式不正确");
  }
  // Re-check after reading: content-length can be absent or wrong with chunked uploads.
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return apiError(413, "请求内容过大");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return apiError(400, "请求内容格式不正确");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return apiError(400, "请求内容格式不正确");
  return value as Record<string, unknown>;
}

async function readCapabilities(request: Request): Promise<string[] | Response> {
  const body = await readJsonObject(request);
  if (body instanceof Response) return body;
  const capabilities = body.capabilities;
  if (!Array.isArray(capabilities) || capabilities.length > 32 || capabilities.some((item) => typeof item !== "string")) {
    return apiError(400, "插件能力格式不正确");
  }
  return capabilities as string[];
}

function optionalText(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && value.length <= MAX_OAUTH_PARAM_CHARS ? value : undefined;
}

/** Maps the authenticated plugin gallery HTTP contract onto the plugin use-case service. */
export async function handleAgentPluginRequest(
  request: Request,
  service: AgentPluginService,
  resolveUser: UserResolver,
): Promise<Response | null> {
  const url = new URL(request.url);
  const basePath = "/api/agent/plugins";
  const isCollection = url.pathname === basePath;
  const isOAuthComplete = url.pathname === `${basePath}/oauth/complete`;
  const installMatch = url.pathname.match(/^\/api\/agent\/plugins\/([^/]+)\/install$/);
  const itemMatch = url.pathname.match(/^\/api\/agent\/plugins\/([^/]+)$/);

  const allowed = (isCollection && request.method === "GET")
    || (isOAuthComplete && request.method === "POST")
    || (installMatch && request.method === "POST")
    || (itemMatch && (request.method === "PUT" || request.method === "DELETE"));
  if (!allowed) return null;

  const key = installMatch?.[1] ?? itemMatch?.[1];
  if (key !== undefined && !PLUGIN_KEY.test(key)) return apiError(404, "插件不存在");

  const userId = await resolveUser();
  if (userId instanceof Response) return userId;
  try {
    if (isCollection) return success(await service.list(userId));
    if (isOAuthComplete) {
      const body = await readJsonObject(request);
      if (body instanceof Response) return body;
      const state = optionalText(body.state);
      const code = optionalText(body.code);
      const error = optionalText(body.error);
      if (!state || code === undefined || error === undefined) return apiError(400, "授权回调参数不正确");
      // Always HTTP 200: this reports the outcome of the provider flow, not a failed API call.
      return success(await service.completeOAuth(userId, { state, code, error }));
    }
    if (request.method === "DELETE") {
      await service.uninstall(userId, key!);
      return success(null);
    }
    const capabilities = await readCapabilities(request);
    if (capabilities instanceof Response) return capabilities;
    return success(installMatch
      ? await service.install(userId, key!, capabilities)
      : await service.updateCapabilities(userId, key!, capabilities));
  } catch (error) {
    if (error instanceof AgentPluginError) return apiError(error.status, error.message);
    console.error("Agent plugin operation failed", error instanceof Error ? error.message : "unknown error");
    return apiError(503, "智能体服务暂不可用");
  }
}

/**
 * Public browser landing for the provider redirect. It performs no state changes and never trusts the
 * caller: it only forwards code/state to the fixed SPA origin, where the signed-in user completes the flow.
 */
export async function handleAgentPluginOAuthCallbackRequest(
  request: Request,
  service: AgentPluginService,
): Promise<Response | null> {
  const url = new URL(request.url);
  // GitHub and Google use the shared `/api/auth/<provider>/callback` path. Notion's connection
  // settings keep the `/api/oauth/notion/callback` URI, so both spellings are accepted.
  const match = url.pathname.match(/^\/api\/(?:auth\/(github|google)|oauth\/(notion))\/callback$/);
  if (!match || request.method !== "GET") return null;
  const provider = (match[1] ?? match[2]) as "github" | "google" | "notion";
  const read = (name: string) => {
    const value = url.searchParams.get(name);
    return value !== null && value.length <= MAX_OAUTH_PARAM_CHARS ? value : null;
  };
  const target = service.callbackRedirect(provider, { code: read("code"), state: read("state"), error: read("error") });
  if (!target) return apiError(503, "插件授权暂未配置");
  return new Response(null, {
    status: 302,
    // The authorization code is in the target URL; keep it out of caches and Referer headers.
    headers: { location: target, "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
}
