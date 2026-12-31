import {
  apiError,
  healthResponse,
  isManagementAuthRoute,
  readyResponse,
  verifyAccessToken,
  verifyServiceRequestToken,
  fetchWithServiceBinding,
  type AccessTokenClaims,
  type WorkerExecutionContextLike,
} from "@dinqor/worker-runtime";
import { ACCESS_POLICY } from "./access-policy.generated.js";
import { ROUTES } from "./routes.generated.js";
import { apiLanguage, localizeApiResponse } from "./api-language.js";
import {
  WORKSPACE_HTTPS_ORIGINS,
  checkSoftRateLimit,
  resolveGatewayDynamicConfig,
  syncGatewayPolicy,
  type GatewayClusterEnv,
  fanoutSharedSettings,
  handleClusterBootstrapRequest,
  handleGatewayTopologyRequest,
  handleGatewayTrafficReportRequest,
  handleRuntimeSettingReveal,
  handleServiceGovernanceUpdateRequest,
  handleSharedSyncCommand,
  recordGatewayTraffic,
  resolveDownstreamTarget,
  updateCachedGatewayConfigFromView,
  type GatewayDynamicConfig,
} from "./cluster-control.js";

type ServiceName =
  | "core"
  | "agent"
  | "platform-integration"
  | "content-automation"
  | "bloghtml-preview"
  | "sms"
  | "payment";

type GatewayEnvironment = GatewayClusterEnv & { ADMIN_GATEWAY_ORIGIN?: string };

interface Route {
  method: string;
  path: string;
  service: ServiceName;
  matcher: RegExp;
}

interface PolicyMatch {
  method?: string | string[];
  path?: string;
  path_pattern?: string;
  path_prefix?: string;
  path_prefix_also?: string;
  path_contains?: string;
}

interface PolicyRule {
  group: string;
  match: PolicyMatch;
  access?: "public" | "excluded" | "authenticated" | "admin";
  identity_mode?: "none" | "optional" | "required";
  token_location?: string;
}

interface AccessDecision {
  access: "public" | "excluded" | "authenticated" | "admin";
  identityMode: "none" | "optional" | "required";
  tokenLocation: string;
}

interface UserIdentity {
  userId: string;
  role?: string;
  jti?: string;
  sid?: string;
}

interface CorsContext {
  origin: string | null;
  allowed: boolean;
  preflight: boolean;
}

const POLICY_GROUPS = [
  "preflight",
  "mcp_oauth",
  "excluded",
  "prefix_rules",
  "explicit_private_get",
  "explicit_public_write",
  "public_get",
  "public_non_api",
  "streams",
  "protected",
] as const;

const POLICY_ROOT = ACCESS_POLICY as unknown as Record<string, unknown>;
const policyRules = loadPolicyRules();
const compiledRoutes: Route[] = ROUTES.map((route) => ({
  ...route,
  matcher: patternToRegExp(route.path),
}));
const SAFE_CORRELATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CORS_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const OPENAPI_METHODS = ["get", "post", "put", "patch", "delete"] as const;

const openApiSuccessSchema = {
  type: "object",
  properties: {
    code: { type: "integer", example: 200 },
    message: { type: "string", example: "success" },
    data: {},
  },
  required: ["code", "message", "data"],
} as const;

const openApiErrorSchema = {
  type: "object",
  properties: {
    code: { type: "integer", example: 401 },
    message: { type: "string", example: "未登录或登录已过期" },
    data: { nullable: true },
  },
  required: ["code", "message", "data"],
} as const;

function openApiPath(routePath: string): string {
  return routePath.replace(/\/\*\*/g, "/{wildcardPath}").replace(/\*/g, "{wildcardSegment}");
}

function openApiDocument(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of ROUTES) {
    const path = openApiPath(route.path);
    const pathItem = paths[path] ?? {};
    const methods = route.method === "ANY"
      ? OPENAPI_METHODS
      : [route.method.toLowerCase() as typeof OPENAPI_METHODS[number]];
    for (const method of methods) {
      if (!(OPENAPI_METHODS as readonly string[]).includes(method) || pathItem[method]) continue;
      const policyPath = path.replace(/\{[^/{}]+\}/g, "1");
      const decision = accessDecision(method.toUpperCase(), policyPath);
      const security = decision.identityMode === "none"
        ? []
        : decision.identityMode === "optional"
          ? [{ bearerAuth: [] }, {}]
          : [{ bearerAuth: [] }];
      const operationId = `${route.service}_${method}_${path}`.replace(/[^A-Za-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");
      const isStream = path === "/api/notifications/events";
      const parameters = [...path.matchAll(/\{([^/{}]+)\}/g)].map((match) => ({
        name: match[1],
        in: "path",
        required: true,
        schema: { type: "string" },
      }));
      const operation: Record<string, unknown> = {
        tags: [route.service],
        summary: `${method.toUpperCase()} ${route.path}`,
        description: `Forwarded by the API Gateway to the ${route.service} Worker.`,
        operationId,
        security,
        parameters,
        responses: {
          "200": {
            description: isStream ? "Server-sent notification events." : "Successful response.",
            content: isStream
              ? { "text/event-stream": { schema: { type: "string" } } }
              : { "application/json": { schema: openApiSuccessSchema } },
          },
          "400": { description: "Invalid request.", content: { "application/json": { schema: openApiErrorSchema } } },
          "401": { description: "Authentication required.", content: { "application/json": { schema: openApiErrorSchema } } },
          "403": { description: "Access denied.", content: { "application/json": { schema: openApiErrorSchema } } },
          "404": { description: "Resource not found.", content: { "application/json": { schema: openApiErrorSchema } } },
          "503": { description: "Service unavailable.", content: { "application/json": { schema: openApiErrorSchema } } },
        },
        "x-route-pattern": route.path,
      };
      if (parameters.length > 0) operation.parameters = parameters;
      if (["post", "put", "patch"].includes(method)) {
        operation.requestBody = {
          required: false,
          content: { "application/json": { schema: { type: "object", additionalProperties: true } } },
        };
      }
      pathItem[method] = operation;
    }
    paths[path] = pathItem;
  }

  return {
    openapi: "3.0.3",
    info: {
      title: "Lyraora API",
      version: "1.0.0",
      description: "Public API routes served by the Cloudflare Workers Gateway. Request and response shapes follow each endpoint's runtime contract.",
    },
    servers: [{ url: "/" }],
    tags: [...new Set(ROUTES.map((route) => route.service))].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
      },
    },
  };
}

const SWAGGER_UI_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Lyraora API 文档</title>
    <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5.33.1/swagger-ui.css" />
  </head>
  <body>
    <div id="swagger-ui"></div>
    <script src="https://unpkg.com/swagger-ui-dist@5.33.1/swagger-ui-bundle.js" crossorigin></script>
    <script src="https://unpkg.com/swagger-ui-dist@5.33.1/swagger-ui-standalone-preset.js" crossorigin></script>
    <script>
      window.ui = SwaggerUIBundle({
        url: "/v3/api-docs",
        dom_id: "#swagger-ui",
        presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
        layout: "StandaloneLayout",
        persistAuthorization: true,
        filter: true,
        validatorUrl: null
      });
    </script>
  </body>
</html>`;

function swaggerUiResponse(): Response {
  return new Response(SWAGGER_UI_HTML, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=300",
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function loadPolicyRules(): PolicyRule[] {
  const rules: PolicyRule[] = [];
  for (const group of POLICY_GROUPS) {
    const configured = POLICY_ROOT[group];
    const candidates = Array.isArray(configured) ? configured : [configured];
    for (const candidate of candidates) {
      if (!isRecord(candidate) || !isRecord(candidate.match)) continue;
      rules.push({
        group,
        match: candidate.match as PolicyMatch,
        access: candidate.access as PolicyRule["access"],
        identity_mode: candidate.identity_mode as PolicyRule["identity_mode"],
        token_location: typeof candidate.token_location === "string"
          ? candidate.token_location
          : undefined,
      });
    }
  }
  return rules;
}

function patternToRegExp(pattern: string): RegExp {
  let parameterIndex = 0;
  const parameters: string[] = [];
  let source = pattern.replace(/\{[^/{}]+\}/g, () => {
    const token = `__D1_PARAM_${parameterIndex++}__`;
    parameters.push(token);
    return token;
  });
  source = source.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  source = source.replace(/\*\*|\*/g, (token) => (token === "**" ? ".*" : "[^/]+"));
  for (const token of parameters) source = source.replace(token, "[^/]+");
  return new RegExp(`^${source}$`);
}

function globMatches(pattern: string, path: string): boolean {
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "*" && pattern[index + 1] === "*") {
      source += ".*";
      index += 1;
    } else if (character === "*") {
      source += "[^/]+";
    } else {
      source += character.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${source}$`).test(path);
}

function methodMatches(expected: string | string[] | undefined, actual: string): boolean {
  if (expected === undefined) return true;
  const candidates = Array.isArray(expected) ? expected : [expected];
  return candidates.some((method) => method === "ANY" || method.toUpperCase() === actual);
}

function ruleMatches(rule: PolicyRule, method: string, path: string): boolean {
  if (!methodMatches(rule.match.method, method)) return false;
  if (rule.group === "preflight" && rule.match.path === "/**") return true;

  if (rule.match.path === path) return true;
  if (rule.match.path_pattern && globMatches(rule.match.path_pattern, path)) return true;
  if (rule.match.path_prefix && path.startsWith(rule.match.path_prefix)) return true;
  if (rule.match.path_prefix_also) {
    const prefix = rule.match.path_prefix_also;
    if (path === prefix || path.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`)) {
      return true;
    }
  }
  return Boolean(rule.match.path_contains && path.includes(rule.match.path_contains));
}

function accessDecision(method: string, path: string): AccessDecision {
  const match = policyRules.find((rule) => ruleMatches(rule, method, path));
  if (match) {
    const access = match.access
      ?? (match.group === "public_get" || match.group === "public_non_api" ? "public" : "authenticated");
    return {
      access,
      identityMode: match.identity_mode
        ?? (access === "authenticated" || access === "admin" ? "required" : "optional"),
      tokenLocation: match.token_location ?? "header",
    };
  }

  const defaults = POLICY_ROOT.default;
  const readRule = isRecord(defaults) && isRecord(defaults.read) ? defaults.read : {};
  const writeRule = isRecord(defaults) && isRecord(defaults.write) ? defaults.write : {};
  const readMethods = Array.isArray(readRule.methods) ? readRule.methods : ["GET", "HEAD", "OPTIONS"];
  const fallback = readMethods.some((candidate) =>
    typeof candidate === "string" && (candidate === "ANY" || candidate.toUpperCase() === method))
    ? readRule
    : writeRule;
  const access = fallback.access === "authenticated" || fallback.access === "admin"
    ? fallback.access
    : "public";
  const identityMode = fallback.identity_mode === "none" || fallback.identity_mode === "optional"
    ? fallback.identity_mode
    : "required";
  return {
    access,
    identityMode,
    tokenLocation: typeof fallback.token_location === "string" ? fallback.token_location : "header",
  };
}

function bearerToken(request: Request, location: string): string | null {
  const authorization = request.headers.get("authorization");
  if (authorization?.startsWith("Bearer ")) {
    const token = authorization.slice(7).trim();
    if (token) return token;
  }
  if (location === "query" || location === "header_or_query") {
    const token = new URL(request.url).searchParams.get("token")?.trim();
    return token || null;
  }
  return null;
}

function trustedIdentity(claims: AccessTokenClaims): UserIdentity | null {
  if (!/^[1-9]\d{0,17}$/.test(claims.sub) || !Number.isSafeInteger(Number(claims.sub))) {
    return null;
  }
  const role = typeof claims.role === "string" && claims.role.trim() ? claims.role : undefined;
  const jti = typeof claims.jti === "string" && claims.jti.trim() ? claims.jti : undefined;
  const sid = typeof claims.sid === "string" && claims.sid.trim() ? claims.sid : undefined;
  return { userId: claims.sub, role, jti, sid };
}

type AuthResolution = "valid" | "invalid" | "unavailable";

async function resolveActiveIdentity(
  token: string,
  identity: UserIdentity,
  env: GatewayEnvironment,
): Promise<AuthResolution> {
  const core = await resolveDownstreamTarget("core", env);
  if ((!core.baseUrl && !core.binding) || !core.token) return "unavailable";

  try {
    const endpoint = new URL("/internal/agent/auth/resolve", core.baseUrl ?? "https://core.internal");
    const response = await fetchWithServiceBinding(core.binding, endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dinqor-service-token": core.token,
      },
      body: JSON.stringify({ accessToken: token }),
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return "unavailable";
    const payload: unknown = await response.json();
    if (!isRecord(payload)) return "unavailable";
    if (payload.userId === null) return "invalid";
    return payload.userId === Number(identity.userId) ? "valid" : "invalid";
  } catch {
    return "unavailable";
  }
}

async function authorize(
  request: Request,
  route: Route,
  decision: AccessDecision,
  env: GatewayEnvironment,
  dynamicConfig: GatewayDynamicConfig,
  requireGatewayActiveSession = false,
): Promise<UserIdentity | null | Response> {
  const mayReadToken = decision.access !== "excluded" && decision.identityMode !== "none";
  const token = mayReadToken ? bearerToken(request, decision.tokenLocation) : null;
  const required = decision.identityMode === "required"
    || decision.access === "authenticated"
    || decision.access === "admin";
  let identity: UserIdentity | null = null;
  let authenticationFailure: Response | null = null;
  if (required && !token) authenticationFailure = apiError(401, "未登录或登录已过期");
  if (token) {
    if (!env.JWT_SECRET || new TextEncoder().encode(env.JWT_SECRET).byteLength < 32) {
      if (required) authenticationFailure = apiError(503, "身份服务尚未配置");
    } else {
      const claims = await verifyAccessToken(token, env.JWT_SECRET);
      identity = claims ? trustedIdentity(claims) : null;
      if (required && !identity) authenticationFailure = apiError(401, "未登录或登录已过期");
    }
  }

  const limited = await applyCoarseRateLimit(request, route, identity, env, dynamicConfig);
  if (limited) return limited;
  if (authenticationFailure) return authenticationFailure;
  if (!identity || !token) return null;

  // Core owns its API session checks, so let it validate Core routes once instead of
  // resolving the same token here and again inside the Core controller.
  if (route.service === "core" && !requireGatewayActiveSession) {
    if (decision.access === "admin" && identity.role !== "ADMIN") {
      return apiError(403, "无权限访问");
    }
    return null;
  }

  const resolution = await resolveActiveIdentity(token, identity, env);
  if (resolution === "unavailable") return required ? apiError(503, "身份服务暂不可用") : null;
  if (resolution !== "valid") return required ? apiError(401, "未登录或登录已过期") : null;

  if (decision.access === "admin" && identity.role !== "ADMIN") {
    return apiError(403, "无权限访问");
  }
  return identity;
}

async function applyCoarseRateLimit(
  request: Request,
  route: Route,
  identity: UserIdentity | null,
  env: GatewayEnvironment,
  dynamicConfig: GatewayDynamicConfig,
): Promise<Response | null> {
  const actor = identity?.userId || request.headers.get("cf-connecting-ip")?.trim() || "unknown";
  // Public media is one URL per image: a page of images must not share a single
  // per-IP bucket, so each object gets its own bucket instead of the wildcard route.
  const pathname = new URL(request.url).pathname;
  const bucketPath = request.method === "GET" && pathname.startsWith("/api/public/blog/media/")
    ? pathname
    : route.path;
  const key = `${route.service}:${route.method}:${bucketPath}:${actor}`;

  if (!checkSoftRateLimit(key, dynamicConfig.softRateLimitPerMinute)) {
    const limited = apiError(429, "请求过于频繁，请稍后再试");
    limited.headers.set("retry-after", "60");
    return limited;
  }

  const rateLimitEnabled = dynamicConfig.rateLimitEnabled === true;
  if (!rateLimitEnabled) return null;
  if (!env.GATEWAY_RATE_LIMITER) return apiError(503, "请求限流服务尚未配置");

  try {
    const result = await env.GATEWAY_RATE_LIMITER.limit({ key });
    if (result.success) return null;
    const limited = apiError(429, "请求过于频繁，请稍后再试");
    limited.headers.set("retry-after", "60");
    return limited;
  } catch {
    return apiError(503, "请求限流服务暂不可用");
  }
}

function correlationId(value: string | null): string {
  const candidate = value?.trim();
  return candidate && SAFE_CORRELATION_ID.test(candidate) ? candidate : crypto.randomUUID();
}

function corsContext(
  request: Request,
  env: GatewayEnvironment,
  dynamicConfig: GatewayDynamicConfig,
): CorsContext {
  const origin = request.headers.get("origin");
  const preflight = request.method === "OPTIONS";
  if (!origin) return { origin: null, allowed: true, preflight };

  const rawOrigins = dynamicConfig.corsAllowedOrigins || "";
  const configured = rawOrigins
    .split(",")
    .map((candidate) => candidate.trim())
    .filter(Boolean);
  const extensionCompletion = /^chrome-extension:\/\/[a-p]{32}$/.test(origin)
    && (request.method === "OPTIONS" || request.method === "POST")
    && /^\/api\/publishing\/(csdn|juejin|wechat_mp|weibo|zhihu|baijiahao|cnblogs|douyin|xiaohongshu|toutiao|51cto|jianshu|segmentfault|oschina|bilibili|tencent_dev|aliyun_dev)\/authorization\/extension\/[0-9a-f-]{36}\/complete$/i
      .test(new URL(request.url).pathname);
  // Credentialed browser requests require an exact origin. Older publications
  // used '*' for the workspace: narrow that legacy value to our HTTPS sites.
  const workspace = !env.ADMIN_GATEWAY_ORIGIN && configured.includes("*") &&
    WORKSPACE_HTTPS_ORIGINS.some(site => site === origin);
  const explicit = configured.includes(origin) && URL.canParse(origin) &&
    new URL(origin).origin === origin && /^https?:\/\//.test(origin);
  const allowed = workspace || explicit || extensionCompletion;
  return { origin, allowed, preflight };
}

function appendVary(headers: Headers, values: string[]): void {
  const current = (headers.get("vary") || "").split(",").map((value) => value.trim()).filter(Boolean);
  const merged = new Map(current.map((value) => [value.toLowerCase(), value]));
  for (const value of values) merged.set(value.toLowerCase(), value);
  if (merged.size > 0) headers.set("vary", [...merged.values()].join(", "));
}

const PUBLIC_BLOG_CACHE_PATH = /^\/api\/blog\/(?:posts(?:\/recent|\/\d+)?|categories|tags(?:\/popular)?)$/;
const PUBLIC_BLOG_CACHE_CONTROL = "public, max-age=30, s-maxage=60, stale-while-revalidate=120";

function edgeCache(): Cache | undefined {
  return (globalThis as { caches?: { default?: Cache } }).caches?.default;
}

function isMiniappClient(request: Request): boolean {
  const referer = request.headers.get("referer") ?? "";
  if (/^https:\/\/servicewechat\.com\//i.test(referer)) return true;
  const userAgent = request.headers.get("user-agent") ?? "";
  return /\bminiProgram\b/i.test(userAgent);
}

function publicBlogCacheKey(request: Request, url: URL): Request | null {
  if (request.method !== "GET" || !PUBLIC_BLOG_CACHE_PATH.test(url.pathname)) return null;
  if (request.headers.has("authorization") || request.headers.has("cookie")) return null;
  if (isMiniappClient(request)) return null;
  const keyUrl = new URL(url.toString());
  const params: [string, string][] = [];
  keyUrl.searchParams.forEach((v, k) => params.push([k, v]));
  params.sort(([a, av], [b, bv]) =>
    a === b ? av.localeCompare(bv) : a.localeCompare(b));
  keyUrl.search = "";
  for (const [k, v] of params) keyUrl.searchParams.append(k, v);
  keyUrl.searchParams.set("__gw_lang", apiLanguage(request.headers.get("accept-language")));
  return new Request(keyUrl.toString(), { method: "GET" });
}

function canCachePublicResponse(response: Response): boolean {
  if (response.status !== 200) return false;
  if (response.headers.has("set-cookie")) return false;
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("application/json")) return false;
  const cacheControl = (response.headers.get("cache-control") ?? "").toLowerCase();
  if (cacheControl.includes("private") || cacheControl.includes("no-store")) return false;
  return true;
}

function stripResponseCorsAndTrace(headers: Headers): void {
  headers.delete("access-control-allow-origin");
  headers.delete("access-control-allow-credentials");
  headers.delete("access-control-max-age");
  headers.delete("x-trace-id");
  headers.delete("x-dinqor-service-token");
  headers.delete("x-dinqor-internal-token");
}

function finishResponse(
  response: Response,
  traceId: string,
  cors: CorsContext,
  request: Request,
): Response {
  if (response.status === 101) return response;

  const headers = new Headers(response.headers);
  headers.set("x-trace-id", traceId);
  headers.delete("x-dinqor-service-token");
  headers.delete("x-dinqor-internal-token");
  if (cors.origin && cors.allowed) {
    headers.set("access-control-allow-origin", cors.origin);
    headers.set("access-control-allow-credentials", "true");
    appendVary(headers, ["Origin"]);
  }
  if (cors.preflight && cors.origin && cors.allowed) {
    headers.set("access-control-allow-methods", CORS_METHODS.join(", "));
    const requestedHeaders = request.headers.get("access-control-request-headers");
    if (requestedHeaders) headers.set("access-control-allow-headers", requestedHeaders);
    headers.set("access-control-max-age", "86400");
    appendVary(headers, ["Access-Control-Request-Method", "Access-Control-Request-Headers"]);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function removeUntrustedHeaders(headers: Headers): void {
  for (const header of [
    "x-user-id",
    "x-user-role",
    "x-dinqor-authenticated-user-id",
    "x-auth-jti",
    "x-auth-sid",
    "x-authenticated-user-id",
    "x-dinqor-service-token",
    "x-dinqor-internal-token",
    "x-dinqor-client-ip",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-real-ip",
    "x-trace-id",
    "x-request-id",
  ]) {
    headers.delete(header);
  }
}

function addTrustedIdentity(headers: Headers, identity: UserIdentity | null): void {
  if (!identity) return;
  headers.set("x-user-id", identity.userId);
  headers.set("x-dinqor-authenticated-user-id", identity.userId);
  if (identity.role) headers.set("x-user-role", identity.role);
  if (identity.jti) headers.set("x-auth-jti", identity.jti);
  if (identity.sid) headers.set("x-auth-sid", identity.sid);
}

function validPreflightMethod(request: Request): boolean {
  const method = request.headers.get("access-control-request-method");
  return !method || CORS_METHODS.includes(method.toUpperCase());
}

const SENSITIVE_QUERY_KEYS = /(token|secret|password|passwd|key|code|signature|auth|ticket|credential)/i;

function sanitizeLogPath(url: URL): string {
  if (!url.search) return url.pathname.slice(0, 512);
  const safe = new URLSearchParams();
  url.searchParams.forEach((value, key) => {
    safe.append(key, SENSITIVE_QUERY_KEYS.test(key) ? "[REDACTED]" : value.slice(0, 120));
  });
  const qs = safe.toString();
  return (qs ? `${url.pathname}?${qs}` : url.pathname).slice(0, 512);
}

async function extractErrorMessage(response: Response): Promise<string | undefined> {
  if (response.status < 400) return undefined;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) return undefined;
  try {
    const payload: unknown = await response.clone().json();
    if (!isRecord(payload)) return undefined;
    const raw = typeof payload.message === "string"
      ? payload.message
      : typeof payload.error === "string"
        ? payload.error
        : "";
    const trimmed = raw.trim();
    return trimmed ? trimmed.slice(0, 300) : undefined;
  } catch {
    return undefined;
  }
}

export default {
  async scheduled(_event: unknown, env: GatewayEnvironment) {
    if (env.GATEWAY_CONFIG_MODE === "mirror" || env.GATEWAY_CONFIG_MODE === "local") await syncGatewayPolicy(env);
  },
  async fetch(
    request: Request,
    env: GatewayEnvironment,
    context?: WorkerExecutionContextLike,
  ): Promise<Response> {
    const started = performance.now();
    const timings: string[] = [];
    const url = new URL(request.url);
    const traceId = correlationId(request.headers.get("x-trace-id"));
    const requestId = correlationId(request.headers.get("x-request-id"));
    let dynamicConfig: GatewayDynamicConfig;
    try {
      // The independent admin entry must remain usable to repair an invalid published policy.
      dynamicConfig = env.ADMIN_GATEWAY_ORIGIN
        ? { revision: 0, governance: {}, corsAllowedOrigins: env.ADMIN_GATEWAY_ORIGIN, rateLimitEnabled: true }
        : await resolveGatewayDynamicConfig(env);
    } catch {
      console.error("gateway.policy.unavailable");
      // Only expose the failure, never proxy or authorize a request without policy.
      // A browser cannot read the real 503 if its preflight also fails.
      const origin = request.headers.get("origin");
      const allowed = WORKSPACE_HTTPS_ORIGINS.some(site => site === origin);
      const preflight = request.method === "OPTIONS";
      const response = preflight && allowed && validPreflightMethod(request)
        ? new Response(null, { status: 204 })
        : await localizeApiResponse(apiError(503, "Runtime settings are unavailable"), request);
      const result = finishResponse(response, traceId, { origin, allowed, preflight }, request);
      result.headers.set("cache-control", "no-store");
      if (preflight) result.headers.delete("access-control-max-age");
      appendVary(result.headers, ["Origin"]);
      return result;
    }
    const cors = corsContext(request, env, dynamicConfig);
    const finish = async (response: Response) => {
      const result = finishResponse(await localizeApiResponse(response, request), traceId, cors, request);
      // Durations only: no identities, tokens or request payloads in diagnostics.
      if (result.status === 101) return result;
      result.headers.append("server-timing", [...timings, `gateway;dur=${(performance.now() - started).toFixed(1)}`].join(", "));
      return result;
    };

    if (request.method === "POST" && url.pathname === "/internal/admin/bootstrap-config") {
      if (!(await verifyServiceRequestToken(request.headers.get("x-dinqor-service-token"), "gateway", env))) {
        return apiError(401, "Service authentication required");
      }
      return handleClusterBootstrapRequest(0, env);
    }

    if (!cors.allowed) return finish(apiError(403, "Origin is not allowed"));
    if (cors.preflight) {
      return finish(validPreflightMethod(request)
        ? new Response(null, { status: 204 })
        : apiError(403, "CORS method is not allowed"));
    }
    if (request.method === "GET" && url.pathname === "/healthz") {
      return finish(healthResponse("gateway"));
    }
    if (request.method === "GET" && url.pathname === "/readyz") {
      return finish(await readyResponse("gateway"));
    }
    if (request.method === "GET" && ["/docs", "/swagger-ui", "/swagger-ui/index.html"].includes(url.pathname)) {
      return finish(swaggerUiResponse());
    }
    if (request.method === "GET" && ["/openapi.json", "/v3/api-docs"].includes(url.pathname)) {
      return finish(new Response(JSON.stringify(openApiDocument()), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "public, max-age=300",
        },
      }));
    }

    const route = compiledRoutes.find((candidate) =>
      (candidate.method === "ANY" || candidate.method === request.method)
      && candidate.matcher.test(url.pathname));
    if (!route) return finish(apiError(404, "Route not found"));

    const governanceMatch = url.pathname.match(/^\/api\/admin\/services\/([a-z0-9-]+)\/governance$/);
    const revealMatch = url.pathname.match(
      /^\/api\/admin\/runtime-settings\/(shared|gateway|core|agent|payment|content-automation|platform-integration|bloghtml-preview|sms)\/reveal$/,
    );
    const isGatewayOrchestrated =
      (request.method === "GET" && url.pathname === "/api/admin/services/topology")
      || (request.method === "GET" && url.pathname === "/api/admin/services/traffic")
      || (request.method === "POST" && url.pathname === "/api/admin/runtime-settings/shared/sync")
      || (request.method === "POST" && url.pathname === "/api/admin/services/bootstrap-config")
      || Boolean(request.method === "POST" && revealMatch)
      || Boolean(request.method === "PUT" && governanceMatch);

    const authStarted = performance.now();
    const sanitizedPath = sanitizeLogPath(url);
    const edgeClientIp = request.headers.get("cf-connecting-ip") ?? undefined;
    const clientUserAgent = request.headers.get("user-agent")?.slice(0, 240) ?? undefined;
    const identity = await authorize(
      request,
      route,
      accessDecision(request.method, url.pathname),
      env,
      dynamicConfig,
      isGatewayOrchestrated,
    );
    timings.push(`auth;dur=${(performance.now() - authStarted).toFixed(1)}`);
    if (identity instanceof Response) {
      if (identity.status >= 400) {
        recordGatewayTraffic({
          service: route.service,
          method: request.method,
          routePattern: route.path,
          path: sanitizedPath,
          status: identity.status,
          latencyMs: performance.now() - started,
          traceId,
          requestId,
          clientIp: edgeClientIp,
          userAgent: clientUserAgent,
          errorReason: identity.status === 429 ? "rate_limited" : `auth_${identity.status}`,
          message: await extractErrorMessage(identity),
        }, env, context);
      }
      return finish(identity);
    }

    const rawAuthenticatedUserId = identity?.userId ? Number(identity.userId) : NaN;
    const authenticatedUserId =
      Number.isSafeInteger(rawAuthenticatedUserId) && rawAuthenticatedUserId > 0
        ? rawAuthenticatedUserId
        : undefined;

    if (isGatewayOrchestrated) {
      if (url.pathname === "/api/admin/services/topology") {
        return finish(await handleGatewayTopologyRequest(env));
      }
      if (url.pathname === "/api/admin/services/traffic") {
        return finish(await handleGatewayTrafficReportRequest(request, env));
      }
      if (url.pathname === "/api/admin/runtime-settings/shared/sync") {
        return finish(await handleSharedSyncCommand(env));
      }
      if (url.pathname === "/api/admin/services/bootstrap-config") {
        return finish(await handleClusterBootstrapRequest(Number(identity?.userId ?? 0), env));
      }
      if (revealMatch) {
        return finish(
          await handleRuntimeSettingReveal(revealMatch[1], Number(identity?.userId ?? 0), request, env),
        );
      }
      if (governanceMatch && identity) {
        return finish(await handleServiceGovernanceUpdateRequest(
          request,
          governanceMatch[1],
          Number(identity.userId),
          env,
        ));
      }
    }

    const serviceRule = dynamicConfig.governance[route.service];
    const isAdminRoute = url.pathname.startsWith("/api/admin/");
    if (serviceRule?.maintenance && !isAdminRoute) {
      const msg = serviceRule.maintenanceMessage
        || dynamicConfig.defaultMaintenanceMessage
        || "该服务当前处于维护模式，请稍后再试";
      recordGatewayTraffic({
        service: route.service,
        method: request.method,
        routePattern: route.path,
        path: sanitizedPath,
        status: 503,
        latencyMs: performance.now() - started,
        traceId,
        requestId,
        userId: authenticatedUserId,
        clientIp: edgeClientIp,
        userAgent: clientUserAgent,
        errorReason: "maintenance",
        message: msg,
      }, env, context);
      return finish(apiError(503, msg));
    }

    const privateAuth = env.ADMIN_GATEWAY_ORIGIN && route.service === "core" && isManagementAuthRoute(request.method, url.pathname)
      ? env.ADMIN_AUTH_SERVICE : undefined;
    const dest = privateAuth ? {binding: privateAuth, baseUrl: null, token: undefined} : await resolveDownstreamTarget(
      route.service,
      env,
      serviceRule?.upstreamUrlOverride,
    );
    if (!privateAuth && ((!dest.baseUrl && !dest.binding) || !dest.token)) {
      const unconfiguredMsg = `Service ${route.service} is not configured`;
      recordGatewayTraffic({
        service: route.service,
        method: request.method,
        routePattern: route.path,
        path: sanitizedPath,
        status: 503,
        latencyMs: performance.now() - started,
        traceId,
        requestId,
        userId: authenticatedUserId,
        clientIp: edgeClientIp,
        userAgent: clientUserAgent,
        errorReason: "service_unconfigured",
        message: unconfiguredMsg,
      }, env, context);
      return finish(apiError(503, unconfiguredMsg));
    }

    const cache = edgeCache();
    const cacheKey = cache ? publicBlogCacheKey(request, url) : null;
    if (cache && cacheKey) {
      const cached = await cache.match(cacheKey).catch(() => undefined);
      if (cached) {
        const hitHeaders = new Headers(cached.headers);
        hitHeaders.set("cache-control", PUBLIC_BLOG_CACHE_CONTROL);
        hitHeaders.set("x-edge-cache", "HIT");
        const hitResponse = finishResponse(
          new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers: hitHeaders }),
          traceId,
          cors,
          request,
        );
        hitResponse.headers.append("server-timing", [...timings, "cache;dur=0.0", `gateway;dur=${(performance.now() - started).toFixed(1)}`].join(", "));
        return hitResponse;
      }
    }

    const upstreamUrl = new URL(`${url.pathname}${url.search}`, dest.baseUrl ?? `https://${route.service}.internal`);
    try {
      const forwarded = new Request(upstreamUrl, request);
      const upstreamRequest = route.service === "agent" && env.AGENT_WRITER_MODE === "isolated"
        ? new Request(forwarded, { redirect: "manual" }) : forwarded;
      removeUntrustedHeaders(upstreamRequest.headers);
      addTrustedIdentity(upstreamRequest.headers, identity);
      upstreamRequest.headers.set("x-trace-id", traceId);
      upstreamRequest.headers.set("x-request-id", requestId);
      if (edgeClientIp) upstreamRequest.headers.set("x-dinqor-client-ip", edgeClientIp);
      if (dest.token) upstreamRequest.headers.set("x-dinqor-service-token", dest.token);
      const upstreamStarted = performance.now();
      let response = await fetchWithServiceBinding(dest.binding, upstreamRequest);
      // Browser XHR cannot read the OSS redirect. Only follow a public media
      // redirect issued by Content, never a client URL or the credentialed request.
      if (request.method === "GET" && url.pathname.startsWith("/api/public/blog/media/") && response.status === 302
        && (url.searchParams.get("download") === "1" || (cors.allowed && cors.origin && request.headers.get("sec-fetch-mode") !== "no-cors"))) {
        const target = new URL(response.headers.get("location") || "about:blank");
        await response.body?.cancel();
        if (target.origin !== "https://dinqor.oss-cn-beijing.aliyuncs.com" || target.username || target.password
          || !target.pathname.startsWith("/photos/")) return finish(new Response(null, {status:502}));
        const file = await fetch(target, { redirect:"manual", signal:AbortSignal.timeout(45000) });
        const type = file.headers.get("content-type")?.split(";")[0] || "";
        if (file.status !== 200 || !/^image\/(png|jpe?g|gif|webp|avif|bmp|tiff)$/i.test(type)) {
          await file.body?.cancel();
          return finish(new Response(null, {status:file.status===404?404:502}));
        }
        response = new Response(file.body,{headers:{"content-type":type,"cache-control":"private, no-store",
          "x-content-type-options":"nosniff", "content-disposition":"attachment", "vary":"Origin, Sec-Fetch-Mode"}});
      }
      const upstreamDur = performance.now() - upstreamStarted;
      timings.push(`upstream;dur=${upstreamDur.toFixed(1)}`);

      if (
        request.method === "PUT"
        && (url.pathname.startsWith("/api/admin/settings/shared/") || url.pathname === "/api/admin/runtime-settings/shared"
          || url.pathname === "/api/admin/runtime-settings/gateway" || url.pathname.startsWith("/api/admin/settings/gateway/"))
        && response.ok
      ) {
        const payload: unknown = await response.clone().json().catch(() => null);
        if (isRecord(payload) && isRecord(payload.data)) {
          if ((url.pathname === "/api/admin/runtime-settings/shared" || url.pathname.startsWith("/api/admin/settings/shared/")) && isRecord(payload.data._fanoutValues)) {
            const fanoutValues = payload.data._fanoutValues;
            const cleanedData = { ...payload.data };
            delete cleanedData._fanoutValues;
            const syncResults = await fanoutSharedSettings(
              Number(cleanedData.revision ?? 0),
              fanoutValues,
              env,
            );
            response = new Response(
              JSON.stringify({ ...payload, data: { ...cleanedData, syncResults } }),
              { status: response.status, headers: response.headers },
            );
          } else if (url.pathname === "/api/admin/runtime-settings/gateway" || url.pathname.startsWith("/api/admin/settings/gateway/")) {
            if (env.GATEWAY_CONFIG_MODE === "local") {
              await syncGatewayPolicy(env).catch(() => console.warn("gateway.policy.sync-deferred"));
            } else updateCachedGatewayConfigFromView(env, payload.data);
          }
        }
      }

      const responseErrorMessage = response.status >= 400
        ? await extractErrorMessage(response)
        : undefined;
      recordGatewayTraffic({
        service: route.service,
        method: request.method,
        routePattern: route.path,
        path: sanitizedPath,
        status: response.status,
        latencyMs: performance.now() - started,
        traceId,
        requestId,
        userId: authenticatedUserId,
        clientIp: edgeClientIp,
        userAgent: clientUserAgent,
        ...(response.status >= 500
          ? { errorReason: `upstream_${response.status}` }
          : response.status >= 400
            ? { errorReason: `client_${response.status}` }
            : {}),
        ...(responseErrorMessage ? { message: responseErrorMessage } : {}),
      }, env, context);
      if (cache && cacheKey && canCachePublicResponse(response)) {
        const localized = await localizeApiResponse(response, request);
        const cacheHeaders = new Headers(localized.headers);
        stripResponseCorsAndTrace(cacheHeaders);
        cacheHeaders.set("cache-control", PUBLIC_BLOG_CACHE_CONTROL);
        const toCache = new Response(localized.clone().body, {
          status: localized.status,
          statusText: localized.statusText,
          headers: cacheHeaders,
        });
        const putTask = cache.put(cacheKey, toCache).catch(() => undefined);
        if (context?.waitUntil) context.waitUntil(putTask);
        const missHeaders = new Headers(localized.headers);
        missHeaders.set("cache-control", PUBLIC_BLOG_CACHE_CONTROL);
        missHeaders.set("x-edge-cache", "MISS");
        const out = finishResponse(
          new Response(localized.body, { status: localized.status, statusText: localized.statusText, headers: missHeaders }),
          traceId,
          cors,
          request,
        );
        out.headers.append("server-timing", [...timings, `gateway;dur=${(performance.now() - started).toFixed(1)}`].join(", "));
        return out;
      }
      return finish(response);
    } catch {
      const unavailableMsg = `Service ${route.service} is unavailable`;
      recordGatewayTraffic({
        service: route.service,
        method: request.method,
        routePattern: route.path,
        path: sanitizedPath,
        status: 502,
        latencyMs: performance.now() - started,
        traceId,
        requestId,
        userId: authenticatedUserId,
        clientIp: edgeClientIp,
        userAgent: clientUserAgent,
        errorReason: "upstream_unavailable",
        message: unavailableMsg,
      }, env, context);
      return finish(apiError(502, unavailableMsg));
    }
  },
};
