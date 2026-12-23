const tokenEncoder = new TextEncoder();
const MAX_JWT_BYTES = 8192;

export interface AccessTokenClaims {
  sub: string;
  exp: number;
  type?: string;
  [claim: string]: unknown;
}

function decodeBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid base64url");
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function encodeBase64Url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function digestName(algorithm: string): "SHA-256" | "SHA-384" | "SHA-512" | null {
  if (algorithm === "HS256") return "SHA-256";
  if (algorithm === "HS384") return "SHA-384";
  if (algorithm === "HS512") return "SHA-512";
  return null;
}

function algorithmForKeyLength(byteLength: number): "HS256" | "HS384" | "HS512" {
  if (byteLength >= 64) return "HS512";
  if (byteLength >= 48) return "HS384";
  if (byteLength >= 32) return "HS256";
  throw new Error("JWT secret must contain at least 32 bytes");
}

function parseJsonObject(bytes: Uint8Array): Record<string, unknown> {
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid JWT object");
  }
  return value as Record<string, unknown>;
}

function hasValidSubject(value: unknown): value is string {
  return typeof value === "string"
    && /^[1-9]\d{0,17}$/.test(value)
    && Number.isSafeInteger(Number(value));
}

async function verifyTokenType(
  token: string,
  secret: string,
  expectedType: "access" | "refresh",
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<AccessTokenClaims | null> {
  if (!secret || tokenEncoder.encode(secret).byteLength < 32
    || !token || tokenEncoder.encode(token).byteLength > MAX_JWT_BYTES) {
    return null;
  }

  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => !part)) return null;

  try {
    const header = parseJsonObject(decodeBase64Url(parts[0]));
    const hash = typeof header.alg === "string" ? digestName(header.alg) : null;
    if (!hash || (header.typ !== undefined && header.typ !== "JWT")) return null;

    const claims = parseJsonObject(decodeBase64Url(parts[1]));
    if (!hasValidSubject(claims.sub)
      || typeof claims.exp !== "number"
      || !Number.isSafeInteger(claims.exp)
      || claims.exp <= nowSeconds
      || (typeof claims.nbf === "number" && claims.nbf > nowSeconds)
      || claims.type !== expectedType) {
      return null;
    }

    const keyBytes = tokenEncoder.encode(secret);
    const keyBuffer = new Uint8Array(keyBytes.byteLength);
    keyBuffer.set(keyBytes);
    const key = await crypto.subtle.importKey(
      "raw",
      keyBuffer.buffer as ArrayBuffer,
      { name: "HMAC", hash },
      false,
      ["verify"],
    );
    const signature = decodeBase64Url(parts[2]);
    const signatureBuffer = new Uint8Array(signature.byteLength);
    signatureBuffer.set(signature);
    const validSignature = await crypto.subtle.verify(
      "HMAC",
      key,
      signatureBuffer.buffer as ArrayBuffer,
      tokenEncoder.encode(parts[0] + "." + parts[1]),
    );
    return validSignature ? claims as AccessTokenClaims : null;
  } catch {
    return null;
  }
}

/** Verifies the HMAC access tokens issued by the existing identity service. */
export function verifyAccessToken(
  token: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<AccessTokenClaims | null> {
  return verifyTokenType(token, secret, "access", nowSeconds);
}

/** Verifies stateless refresh JWTs used while the legacy refresh protocol is enabled. */
export function verifyRefreshToken(
  token: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<AccessTokenClaims | null> {
  return verifyTokenType(token, secret, "refresh", nowSeconds);
}

/** Signs a Java-compatible HMAC JWT using the key-strength algorithm JJWT selects. */
export async function signJwtToken(
  subject: string,
  secret: string,
  claims: Record<string, unknown>,
  ttlSeconds: number,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const secretBytes = tokenEncoder.encode(secret);
  if (!/^[1-9]\d{0,17}$/.test(subject)
    || !Number.isSafeInteger(Number(subject))
    || !Number.isSafeInteger(ttlSeconds)
    || ttlSeconds <= 0
    || !Number.isSafeInteger(nowSeconds)
    || !Number.isSafeInteger(nowSeconds + ttlSeconds)) {
    throw new Error("Invalid JWT subject or lifetime");
  }
  const algorithm = algorithmForKeyLength(secretBytes.byteLength);
  const hash = digestName(algorithm);
  if (!hash) throw new Error("Unsupported JWT signature algorithm");

  const header = encodeBase64Url(tokenEncoder.encode(JSON.stringify({ alg: algorithm, typ: "JWT" })));
  const payload = encodeBase64Url(tokenEncoder.encode(JSON.stringify({
    ...claims,
    sub: subject,
    jti: crypto.randomUUID(),
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
  })));
  const unsignedToken = header + "." + payload;
  const keyBytes = new Uint8Array(secretBytes.byteLength);
  keyBytes.set(secretBytes);
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes.buffer as ArrayBuffer,
    { name: "HMAC", hash },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, tokenEncoder.encode(unsignedToken));
  return unsignedToken + "." + encodeBase64Url(new Uint8Array(signature));
}

export interface D1Binding {
  prepare(query: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<D1Result[]>;
}

/** HTTP entrypoint exposed by a Cloudflare service binding. */
export interface WorkerServiceBinding {
  fetch(request: Request): Promise<Response>;
}

/** Uses a same-account service binding when present and keeps HTTPS as the cross-account fallback. */
export function fetchWithServiceBinding(
  binding: WorkerServiceBinding | undefined,
  input: string | URL | Request,
  init?: RequestInit,
  fallback: typeof fetch = fetch,
): Promise<Response> {
  if (!binding) return fallback(input, init);
  const request = input instanceof Request ? input : new Request(input, init);
  return binding.fetch(request);
}

export interface D1PreparedStatement {
  bind(...values: (string | number | null)[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(columnName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[]; meta?: D1ReadStats }>;
  run(): Promise<D1Result>;
}

interface D1ReadStats { rows_read?: number; rows_written?: number }

type D1Workload = 'core.logs' | 'core.traffic' | 'agent.report.search' | 'agent.report.tools'
  | 'agent.report.generation' | 'agent.workspace.results' | 'agent.workspace.python'
  | 'agent.replay' | 'agent.dispatch' | 'agent.approvals' | 'agent.charges';
const d1Counters = new Map<D1Workload, { since: number; statements: number; reads: number; writes: number; maxRead: number }>();

/** Best-effort isolate-local diagnostics, not a billing meter. No SQL, arguments or data rows. */
export function recordD1Usage(workload: D1Workload, ...results: Array<{meta?: D1ReadStats}>): void {
  const now = Date.now();
  const stats = d1Counters.get(workload) ?? { since: now, statements: 0, reads: 0, writes: 0, maxRead: 0 };
  for (const {meta} of results) {
    if (typeof meta?.rows_read !== 'number') continue;
    stats.statements++;
    stats.reads += meta.rows_read;
    stats.writes += meta.rows_written ?? 0;
    stats.maxRead = Math.max(stats.maxRead, meta.rows_read);
  }
  if (!stats.statements) return;
  if (stats.reads >= 1000 || stats.writes >= 500 || now - stats.since >= 300_000) {
    console.info('d1.usage', { workload, ...stats });
    d1Counters.delete(workload);
  } else d1Counters.set(workload, stats);
}

export interface D1Result {
  success: boolean;
  meta: { changes: number } & D1ReadStats;
  results?: Array<Record<string, unknown>>;
}

export interface ServiceEnvironment {
  DB?: D1Binding;
  INTERNAL_SERVICE_TOKEN?: string;
  INTERNAL_SERVICE_TOKEN_NEXT?: string;
  CLUSTER_INTERNAL_SECRET?: string;
  MASTER_ENCRYPTION_KEY?: string;
  JWT_SECRET?: string;
  RUNTIME_SETTINGS_ENABLED?: string;
  RUNTIME_SETTINGS_ENCRYPTION_KEY?: string;
}

const hkdfSubkeyCache = new Map<string, string>();
const clusterTokenCache = new Map<string, { bucket: number; token: string }>();

function encodeStandardBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeStandardBase64(value: string): Uint8Array | null {
  try {
    const binary = atob(value.trim());
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

/** Derives a deterministic 32-byte Base64 AES key per domain purpose from MASTER_ENCRYPTION_KEY via HKDF-SHA256. */
export async function deriveMasterSubkey(
  masterKeyBase64: string | undefined,
  purpose: string,
): Promise<string | undefined> {
  if (!masterKeyBase64 || !purpose) return undefined;
  const cacheKey = `${masterKeyBase64}:${purpose}`;
  const cached = hkdfSubkeyCache.get(cacheKey);
  if (cached) return cached;

  const masterBytes = decodeStandardBase64(masterKeyBase64);
  if (!masterBytes || masterBytes.byteLength !== 32) return undefined;
  const keyBuffer = new Uint8Array(masterBytes.byteLength);
  keyBuffer.set(masterBytes);
  const baseKey = await crypto.subtle.importKey(
    "raw",
    keyBuffer.buffer as ArrayBuffer,
    "HKDF",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: tokenEncoder.encode("dinqor-master-key-v1"),
      info: tokenEncoder.encode(purpose),
    },
    baseKey,
    256,
  );
  const derived = encodeStandardBase64(new Uint8Array(bits));
  if (hkdfSubkeyCache.size > 256) hkdfSubkeyCache.clear();
  hkdfSubkeyCache.set(cacheKey, derived);
  return derived;
}

/** Signs a short-lived audience-bound internal service token from CLUSTER_INTERNAL_SECRET. */
export async function signClusterServiceToken(
  clusterSecret: string,
  targetService: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const secretBytes = tokenEncoder.encode(clusterSecret);
  if (secretBytes.byteLength < 32 || !/^[a-z0-9-]+$/.test(targetService)) {
    throw new Error("Invalid cluster secret or target service");
  }
  const bucket = Math.floor(nowSeconds / 60);
  const cacheKey = `${clusterSecret}:${targetService}`;
  const cached = clusterTokenCache.get(cacheKey);
  if (cached && cached.bucket === bucket) return cached.token;

  const keyBuffer = new Uint8Array(secretBytes.byteLength);
  keyBuffer.set(secretBytes);
  const key = await crypto.subtle.importKey(
    "raw",
    keyBuffer.buffer as ArrayBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const payload = `v1.${nowSeconds}.${targetService}`;
  const signature = await crypto.subtle.sign("HMAC", key, tokenEncoder.encode(payload));
  const token = `${payload}.${encodeBase64Url(new Uint8Array(signature))}`;
  if (clusterTokenCache.size > 128) clusterTokenCache.clear();
  clusterTokenCache.set(cacheKey, { bucket, token });
  return token;
}

/** Verifies an audience-bound cluster service token within a 5-minute clock-skew window. */
export async function verifyClusterServiceToken(
  token: string | null | undefined,
  clusterSecret: string | undefined,
  expectedService: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!token || !clusterSecret) return false;
  const secretBytes = tokenEncoder.encode(clusterSecret);
  if (secretBytes.byteLength < 32) return false;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "v1" || parts[2] !== expectedService) return false;
  if (!/^\d{1,12}$/.test(parts[1])) return false;
  const issuedAt = Number(parts[1]);
  if (!Number.isSafeInteger(issuedAt) || Math.abs(nowSeconds - issuedAt) > 300) return false;

  try {
    const signature = decodeBase64Url(parts[3]);
    const signatureBuffer = new Uint8Array(signature.byteLength);
    signatureBuffer.set(signature);
    const keyBuffer = new Uint8Array(secretBytes.byteLength);
    keyBuffer.set(secretBytes);
    const key = await crypto.subtle.importKey(
      "raw",
      keyBuffer.buffer as ArrayBuffer,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      "HMAC",
      key,
      signatureBuffer.buffer as ArrayBuffer,
      tokenEncoder.encode(`${parts[0]}.${parts[1]}.${parts[2]}`),
    );
  } catch {
    return false;
  }
}

/** Resolves an explicit per-service token first, falling back to CLUSTER_INTERNAL_SECRET. */
export async function resolveOutgoingServiceToken(
  explicitToken: string | undefined,
  clusterSecret: string | undefined,
  targetService: string,
): Promise<string | undefined> {
  if (explicitToken) return explicitToken;
  if (clusterSecret && tokenEncoder.encode(clusterSecret).byteLength >= 32) {
    return signClusterServiceToken(clusterSecret, targetService);
  }
  return undefined;
}

/** Validates incoming x-dinqor-service-token against static service tokens or CLUSTER_INTERNAL_SECRET. */
export async function verifyServiceRequestToken(
  received: string | null,
  service: string,
  env: ServiceEnvironment,
): Promise<boolean> {
  if (!received) return false;
  const validTokens = [env.INTERNAL_SERVICE_TOKEN, env.INTERNAL_SERVICE_TOKEN_NEXT]
    .filter((token): token is string => Boolean(token));
  if (validTokens.includes(received)) return true;
  return verifyClusterServiceToken(received, env.CLUSTER_INTERNAL_SECRET, service);
}

/** Returns secret-free readiness, migration, and runtime-configuration facts for cluster diagnostics. */
export async function serviceDiagnosticsResponse(
  service: string,
  env: ServiceEnvironment,
): Promise<Response> {
  let database: "ok" | "unavailable" | "none" = "none";
  let appliedMigrations: number | null = null;
  let runtimeRevision = 0;
  let sharedRevision = 0;

  if (env.DB) {
    try {
      const ok = await env.DB.prepare("SELECT 1 AS ok").first<{ ok: number }>();
      database = ok?.ok === 1 ? "ok" : "unavailable";
    } catch {
      database = "unavailable";
    }
    if (database === "ok") {
      try {
        const mig = await env.DB.prepare("SELECT COUNT(*) AS count FROM d1_migrations").first<{ count: number }>();
        if (typeof mig?.count === "number") appliedMigrations = Number(mig.count);
      } catch {
        appliedMigrations = null;
      }
      try {
        const rt = await env.DB.prepare("SELECT revision FROM admin_runtime_settings WHERE id=1").first<{ revision: number }>();
        if (typeof rt?.revision === "number") runtimeRevision = Number(rt.revision);
      } catch {
        runtimeRevision = 0;
      }
      try {
        const sh = await env.DB.prepare("SELECT shared_revision FROM admin_shared_runtime_settings WHERE id=1").first<{ shared_revision: number }>();
        if (typeof sh?.shared_revision === "number") sharedRevision = Number(sh.shared_revision);
      } catch {
        sharedRevision = 0;
      }
    }
  }

  const explicitKey = decodeStandardBase64(env.RUNTIME_SETTINGS_ENCRYPTION_KEY ?? "");
  const masterKey = decodeStandardBase64(env.MASTER_ENCRYPTION_KEY ?? "");
  const encryptionReady = Boolean(
    (explicitKey && explicitKey.byteLength === 32) || (masterKey && masterKey.byteLength === 32),
  );
  const runtimeEnabled = env.RUNTIME_SETTINGS_ENABLED === "true"
    || (env.RUNTIME_SETTINGS_ENABLED === undefined && Boolean(masterKey && masterKey.byteLength === 32));
  const serviceAuthReady = Boolean(
    env.INTERNAL_SERVICE_TOKEN
    || (env.CLUSTER_INTERNAL_SECRET && tokenEncoder.encode(env.CLUSTER_INTERNAL_SECRET).byteLength >= 32),
  );
  const jwtSecretReady = Boolean(env.JWT_SECRET && tokenEncoder.encode(env.JWT_SECRET).byteLength >= 32);
  const healthy = (database === "ok" || database === "none") && serviceAuthReady;

  return jsonResponse({
    status: healthy ? "ready" : "not_ready",
    service,
    database,
    appliedMigrations,
    runtimeSettings: {
      enabled: runtimeEnabled,
      encryptionReady,
      revision: runtimeRevision,
      sharedRevision,
    },
    bootstrap: {
      serviceAuthReady,
      masterKeyConfigured: Boolean(masterKey && masterKey.byteLength === 32),
      jwtSecretReady,
    },
    checkedAt: new Date().toISOString(),
  }, healthy ? 200 : 503);
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function healthResponse(service: string): Response {
  return jsonResponse({ status: "ok", service });
}

export async function readyResponse(
  service: string,
  database?: D1Binding,
): Promise<Response> {
  if (!database) return jsonResponse({ status: "ready", service });

  try {
    const result = await database.prepare("SELECT 1 AS ok").first<{ ok: number }>();
    if (result?.ok !== 1) throw new Error("D1 readiness query returned no result");
    return jsonResponse({ status: "ready", service, database: "ok" });
  } catch {
    return jsonResponse(
      { status: "not_ready", service, database: "unavailable" },
      503,
    );
  }
}

export function apiError(
  status: number,
  message: string,
  data: unknown = null,
): Response {
  return jsonResponse({ code: status, message, data }, status);
}

export type BusinessRequestHandler<E extends ServiceEnvironment> = (
  request: Request,
  env: E,
  context: WorkerExecutionContextLike,
) => Promise<Response | null>;

export type PublicBusinessRequestHandler<E extends ServiceEnvironment> = BusinessRequestHandler<E>;

export interface WorkerExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export function createBusinessService<E extends ServiceEnvironment = ServiceEnvironment>(
  service: string,
  handleBusinessRequest?: BusinessRequestHandler<E>,
  handlePublicRequest?: PublicBusinessRequestHandler<E>,
) {
  return {
    async fetch(request: Request, env: E, context: WorkerExecutionContextLike): Promise<Response> {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/healthz") {
        return healthResponse(service);
      }
      if (request.method === "GET" && url.pathname === "/readyz") {
        return readyResponse(service, env.DB);
      }

      if (handlePublicRequest) {
        const publicResponse = await handlePublicRequest(request, env, context);
        if (publicResponse) return publicResponse;
      }

      const received = request.headers.get("x-dinqor-service-token");
      if (!(await verifyServiceRequestToken(received, service, env))) {
        return apiError(401, "Service authentication required");
      }
      if (request.method === "GET" && url.pathname === "/internal/admin/diagnostics") {
        return serviceDiagnosticsResponse(service, env);
      }

      if (handleBusinessRequest) {
        const response = await handleBusinessRequest(request, env, context);
        if (response) return response;
      }

      return apiError(501, `${service} business routes have not been migrated`);
    },
  };
}

export interface AdminReportQuery {
  start: string;
  end: string;
  days: number;
  page: number;
  size: number;
  offset: number;
  userId: number | null;
  scope: "all" | "search";
}
/** Only call behind createBusinessService's service authentication. Gateway replaces these headers after session validation. */
export function projectedAdmin(request: Request): number | Response {
  const id = Number(request.headers.get("x-user-id"));
  if (!Number.isSafeInteger(id) || id < 1)
    return apiError(401, "未登录或登录已过期");
  return request.headers.get("x-user-role") === "ADMIN"
    ? id
    : apiError(403, "无权访问");
}
export function adminReportQuery(
  url: URL,
  now = new Date(),
): AdminReportQuery | Response {
  const days = Number(url.searchParams.get("days") ?? 30),
    page = Number(url.searchParams.get("page") ?? 1),
    size = Number(url.searchParams.get("size") ?? 20);
  const scope = url.searchParams.get("scope") ?? "all";
  if (scope !== "all" && scope !== "search")
    return apiError(400, "请求内容格式不正确");
  const raw = url.searchParams.get("userId"),
    userId = raw === null ? null : Number(raw);
  if (
    ![1, 7, 30, 90].includes(days) ||
    !Number.isSafeInteger(page) ||
    page < 1 ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > 100 ||
    !Number.isSafeInteger((page - 1) * size) ||
    (userId !== null && (!Number.isSafeInteger(userId) || userId < 1))
  )
    return apiError(400, "分页参数超出范围");
  const end = new Date(now);
  end.setUTCHours(0, 0, 0, 0);
  end.setUTCDate(end.getUTCDate() + 1);
  return {
    days,
    page,
    size,
    scope,
    offset: (page - 1) * size,
    userId,
    start: new Date(end.getTime() - days * 86400000).toISOString(),
    end: end.toISOString(),
  };
}
export function adminSuccess(data: unknown): Response {
  const response = jsonResponse({ code: 200, message: "success", data });
  response.headers.set("cache-control", "no-store");
  return response;
}
/** Formats a non-reversible masked summary so admins can identify configured secrets without exposing usable credentials. */
export function maskSecret(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes("-----BEGIN") || trimmed.includes("\n")) {
    const headerMatch = trimmed.match(/-----BEGIN\s+([A-Z0-9 _-]+)-----/);
    const label = headerMatch ? headerMatch[1].trim() : "PEM";
    const body = trimmed
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith("-----"))
      .join("")
      .replace(/\s+/g, "");
    const tail = body.length >= 12 ? body.slice(-4) : "";
    return tail ? `${label} ••••${tail}` : `${label} ••••`;
  }
  if (trimmed.length >= 12) {
    return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
  }
  if (trimmed.length >= 8) {
    return `${trimmed.slice(0, 2)}••••${trimmed.slice(-2)}`;
  }
  return "••••";
}
export async function adminObject(
  request: Request,
  maxBytes = 8192,
): Promise<Record<string, unknown> | Response> {
  if (!request.body) return apiError(400, "请求内容格式不正确");
  const reader = request.body.getReader();
  let count = 0,
    raw = "";
  const decoder = new TextDecoder();
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      count += item.value.length;
      if (count > maxBytes) return apiError(413, "请求内容过大");
      raw += decoder.decode(item.value, { stream: true });
    }
    const value: unknown = JSON.parse(raw + decoder.decode());
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : apiError(400, "请求内容格式不正确");
  } catch {
    return apiError(400, "请求内容格式不正确");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Only these method/path pairs can reach the private Core AdminAuthV1 entrypoint. */
const managementAuthRoutes = new Set([
  'GET /api/auth/code', 'POST /api/auth/login', 'GET /api/auth/me',
  'POST /api/auth/refresh', 'POST /api/auth/logout', 'GET /api/auth/validate',
  'GET /api/auth/sms/config', 'POST /api/auth/sms/send', 'POST /api/auth/sms/login',
  'POST /api/auth/qr/create', 'GET /api/auth/qr/status', 'POST /api/auth/qr/exchange',
]);
export function isManagementAuthRoute(method: string, path: string) {
  return managementAuthRoutes.has(`${method} ${path}`);
}
