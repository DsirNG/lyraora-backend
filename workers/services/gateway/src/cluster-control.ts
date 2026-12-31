import { agentProbePaths, isolatedAgentOrigin, sourceAgentOrigin } from "@dinqor/worker-runtime/agent-topology";
import { sendLogSamples, type LogWriterConfig } from "./mappers/admin-log-writer.js";
import {
  adminSuccess,
  apiError,
  fetchWithServiceBinding,
  resolveOutgoingServiceToken,
  type D1Binding,
  type WorkerExecutionContextLike,
  type WorkerServiceBinding,
} from "@dinqor/worker-runtime";
import { BILLING_DEFAULTS } from "@dinqor/worker-runtime/settings";
import { SERVICE_CATALOG } from "./service-catalog.generated.js";
import { ROUTES } from "./routes.generated.js";

export type DownstreamServiceName =
  | "core"
  | "agent"
  | "platform-integration"
  | "content-automation"
  | "bloghtml-preview"
  | "sms"
  | "payment";

export const DOWNSTREAM_SERVICES: readonly DownstreamServiceName[] = [
  "core",
  "agent",
  "payment",
  "platform-integration",
  "content-automation",
  "bloghtml-preview",
  "sms",
];

export const SHARED_SYNC_TARGETS: readonly DownstreamServiceName[] = [
  "core",
  "agent",
  "content-automation",
  "platform-integration",
  "bloghtml-preview",
];

export interface ServiceGovernanceRule {
  maintenance?: boolean;
  maintenanceMessage?: string;
  upstreamUrlOverride?: string;
}

export interface GatewayDynamicConfig {
  revision: number;
  corsAllowedOrigins?: string;
  rateLimitEnabled?: boolean;
  softRateLimitPerMinute?: number;
  defaultMaintenanceMessage?: string;
  governance: Partial<Record<DownstreamServiceName, ServiceGovernanceRule>>;
}

export interface GatewayClusterEnv extends LogWriterConfig {
  GATEWAY_CONFIG_DB?: D1Binding;
  GATEWAY_CONFIG_MODE?: string;
  JWT_SECRET?: string;
  CLUSTER_INTERNAL_SECRET?: string;
  CORS_ALLOWED_ORIGINS?: string;
  GATEWAY_RATE_LIMIT_ENABLED?: string;
  GATEWAY_RATE_LIMITER?: {
    limit(input: { key: string }): Promise<{ success: boolean }>;
  };
  CORE_SERVICE_URL?: string;
  CORE_SERVICE_TOKEN?: string;
  CORE_SERVICE?: WorkerServiceBinding;
  ADMIN_AUTH_SERVICE?: WorkerServiceBinding;
  /** Deployment only. Unset preserves legacy routing until the reviewed cutover. */
  AGENT_WRITER_MODE?: string;
  AGENT_PREVIOUS_ORIGIN?: string;
  AGENT_SERVICE_URL?: string;
  AGENT_SERVICE_TOKEN?: string;
  AGENT_SERVICE?: WorkerServiceBinding;
  PLATFORM_INTEGRATION_SERVICE_URL?: string;
  PLATFORM_INTEGRATION_SERVICE_TOKEN?: string;
  PLATFORM_INTEGRATION_SERVICE?: WorkerServiceBinding;
  CONTENT_AUTOMATION_SERVICE_URL?: string;
  CONTENT_AUTOMATION_SERVICE_TOKEN?: string;
  CONTENT_AUTOMATION_SERVICE?: WorkerServiceBinding;
  BLOGHTML_PREVIEW_SERVICE_URL?: string;
  BLOGHTML_PREVIEW_SERVICE_TOKEN?: string;
  BLOGHTML_PREVIEW_SERVICE?: WorkerServiceBinding;
  SMS_SERVICE_URL?: string;
  SMS_SERVICE_TOKEN?: string;
  SMS_SERVICE?: WorkerServiceBinding;
  PAYMENT_SERVICE_URL?: string;
  PAYMENT_SERVICE_TOKEN?: string;
  PAYMENT_SERVICE?: WorkerServiceBinding;
}

interface PendingBucket {
  minuteUtc: string;
  service: string;
  requests: number;
  status2xx: number;
  status4xx: number;
  status5xx: number;
  totalLatencyMs: number;
  maxLatencyMs: number;
}

interface PendingErrorSample {
  occurredAt: string;
  traceId: string;
  service: string;
  method: string;
  routePattern: string;
  status: number;
  latencyMs: number;
  reason: string;
}

interface PendingSystemLog {
  occurredAt: string;
  level: "ERROR" | "WARN" | "INFO";
  service: string;
  method: string;
  path: string;
  routePattern: string;
  status: number;
  latencyMs: number;
  traceId: string;
  requestId: string;
  userId: number | null;
  clientIp: string;
  userAgent: string;
  message: string;
}

const CONFIG_CACHE_TTL_MS = 15_000;
const LOCAL_POLICY_CACHE_TTL_MS = 120_000;
const FLUSH_INTERVAL_MS = 120_000;
const FLUSH_BATCH_THRESHOLD = 200;
const SLOW_REQUEST_THRESHOLD_MS = 1500;

const dynamicConfigCache = new Map<
  string,
  { expiresAt: number; refreshing: boolean; config: GatewayDynamicConfig }
>();

const softRateBuckets = new Map<string, { windowMinute: number; count: number }>();
const pendingBuckets = new Map<string, PendingBucket>();
const pendingErrors: PendingErrorSample[] = [];
const pendingLogs: PendingSystemLog[] = [];
let pendingRequestTotal = 0;
let lastTrafficFlushMs = 0;
let flushInFlight = false;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const snapshotStores = new WeakMap<D1Binding, number>();
let nextStore = 0;
function cacheNamespace(env: GatewayClusterEnv): string {
  if (env.GATEWAY_CONFIG_DB) {
    const db = env.GATEWAY_CONFIG_DB;
    if (!snapshotStores.has(db)) snapshotStores.set(db, ++nextStore);
    return `snapshot:${snapshotStores.get(db)}:${env.GATEWAY_CONFIG_MODE}`;
  }
  return env.CORE_SERVICE_URL || (env.CORE_SERVICE ? "service-binding:core" : "default");
}

function parseHttpsOriginUrl(raw: string | undefined): URL | null {
  if (!raw) return null;
  try {
    const url = new URL(raw.trim());
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    ) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

export function parseServiceBaseUrl(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    const isLocalHttp =
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1");
    if (
      (url.protocol !== "https:" && !isLocalHttp) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    ) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

// Keep user requests and control-plane fanout on the same writer, even with a stale policy snapshot.
function pinnedAgent(env: GatewayClusterEnv) {
  if (env.AGENT_WRITER_MODE === "source" && env.AGENT_SERVICE && env.AGENT_SERVICE_URL === undefined &&
      (env.AGENT_PREVIOUS_ORIGIN === undefined || isolatedAgentOrigin(env.AGENT_PREVIOUS_ORIGIN))) {
    return { origin: sourceAgentOrigin, previous: env.AGENT_PREVIOUS_ORIGIN, binding: env.AGENT_SERVICE };
  }
  if (env.AGENT_WRITER_MODE === "isolated" && env.AGENT_SERVICE === undefined &&
      env.AGENT_PREVIOUS_ORIGIN === undefined && isolatedAgentOrigin(env.AGENT_SERVICE_URL)) {
    return { origin: env.AGENT_SERVICE_URL, previous: sourceAgentOrigin, binding: undefined };
  }
  return null;
}

const hasWriterPin = (env: GatewayClusterEnv) =>
  env.AGENT_WRITER_MODE !== undefined || env.AGENT_PREVIOUS_ORIGIN !== undefined;

export async function resolveDownstreamTarget(
  service: DownstreamServiceName,
  env: GatewayClusterEnv,
  overrideUrl?: string,
): Promise<{
  baseUrl: URL | null;
  token: string | undefined;
  binding: WorkerServiceBinding | undefined;
}> {
  let configuredUrl: string | undefined;
  let explicitToken: string | undefined;
  let binding: WorkerServiceBinding | undefined;

  switch (service) {
    case "core":
      configuredUrl = env.CORE_SERVICE_URL;
      explicitToken = env.CORE_SERVICE_TOKEN;
      binding = env.CORE_SERVICE;
      break;
    case "agent":
      if (hasWriterPin(env)) {
        const pin = pinnedAgent(env);
        if (!pin) return { baseUrl: null, binding: undefined, token: undefined };
        return { baseUrl: pin.binding ? null : new URL(pin.origin), binding: pin.binding,
          token: await resolveOutgoingServiceToken(env.AGENT_SERVICE_TOKEN, env.CLUSTER_INTERNAL_SECRET, "agent") };
      }
      configuredUrl = env.AGENT_SERVICE_URL;
      explicitToken = env.AGENT_SERVICE_TOKEN;
      binding = env.AGENT_SERVICE;
      break;
    case "platform-integration":
      configuredUrl = env.PLATFORM_INTEGRATION_SERVICE_URL;
      explicitToken = env.PLATFORM_INTEGRATION_SERVICE_TOKEN;
      binding = env.PLATFORM_INTEGRATION_SERVICE;
      break;
    case "content-automation":
      configuredUrl = env.CONTENT_AUTOMATION_SERVICE_URL;
      explicitToken = env.CONTENT_AUTOMATION_SERVICE_TOKEN;
      binding = env.CONTENT_AUTOMATION_SERVICE;
      break;
    case "bloghtml-preview":
      configuredUrl = env.BLOGHTML_PREVIEW_SERVICE_URL;
      explicitToken = env.BLOGHTML_PREVIEW_SERVICE_TOKEN;
      binding = env.BLOGHTML_PREVIEW_SERVICE;
      break;
    case "sms":
      configuredUrl = env.SMS_SERVICE_URL;
      explicitToken = env.SMS_SERVICE_TOKEN;
      binding = env.SMS_SERVICE;
      break;
    case "payment":
      configuredUrl = env.PAYMENT_SERVICE_URL;
      explicitToken = env.PAYMENT_SERVICE_TOKEN;
      binding = env.PAYMENT_SERVICE;
      break;
  }

  const overrideBase = parseHttpsOriginUrl(overrideUrl);
  const baseUrl = overrideBase ?? parseServiceBaseUrl(configuredUrl);
  const token = await resolveOutgoingServiceToken(
    explicitToken,
    env.CLUSTER_INTERNAL_SECRET,
    service,
  );
  // If an explicit HTTPS override URL is configured, route over HTTPS rather than the same-account binding.
  return {
    baseUrl,
    token,
    binding: overrideBase ? undefined : binding,
  };
}

function parseDynamicConfigFromValues(
  revision: number,
  values: Record<string, unknown>,
): GatewayDynamicConfig {
  const governance: Partial<Record<DownstreamServiceName, ServiceGovernanceRule>> = {};
  const rawGov = values.GATEWAY_MAINTENANCE_SERVICES;
  if (typeof rawGov === "string" && rawGov.trim()) {
    try {
      const parsed: unknown = JSON.parse(rawGov);
      if (isRecord(parsed)) {
        for (const svc of DOWNSTREAM_SERVICES) {
          const entry = parsed[svc];
          if (isRecord(entry)) {
            governance[svc] = {
              maintenance: entry.maintenance === true,
              maintenanceMessage:
                typeof entry.maintenanceMessage === "string"
                  ? entry.maintenanceMessage.trim()
                  : undefined,
              upstreamUrlOverride:
                typeof entry.upstreamUrlOverride === "string" &&
                parseHttpsOriginUrl(entry.upstreamUrlOverride)
                  ? entry.upstreamUrlOverride.trim()
                  : undefined,
            };
          } else if (entry === true) {
            governance[svc] = { maintenance: true };
          }
        }
      }
    } catch {
      // Malformed JSON falls back safely to no maintenance rules.
    }
  }

  const cors =
    typeof values.CORS_ALLOWED_ORIGINS === "string" && values.CORS_ALLOWED_ORIGINS.trim()
      ? values.CORS_ALLOWED_ORIGINS.trim()
      : undefined;
  const rateEnabled =
    values.GATEWAY_RATE_LIMIT_ENABLED === "true"
      ? true
      : values.GATEWAY_RATE_LIMIT_ENABLED === "false"
        ? false
        : undefined;
  const softLimitRaw =
    typeof values.GATEWAY_SOFT_RATE_LIMIT_PER_MINUTE === "string" &&
    /^\d+$/.test(values.GATEWAY_SOFT_RATE_LIMIT_PER_MINUTE)
      ? Number(values.GATEWAY_SOFT_RATE_LIMIT_PER_MINUTE)
      : undefined;
  const defaultMsg =
    typeof values.GATEWAY_MAINTENANCE_MESSAGE === "string" &&
    values.GATEWAY_MAINTENANCE_MESSAGE.trim()
      ? values.GATEWAY_MAINTENANCE_MESSAGE.trim()
      : undefined;

  return {
    revision,
    corsAllowedOrigins: cors,
    rateLimitEnabled: rateEnabled,
    softRateLimitPerMinute:
      softLimitRaw && softLimitRaw >= 10 ? softLimitRaw : undefined,
    defaultMaintenanceMessage: defaultMsg,
    governance,
  };
}

async function fetchCoreInternalJson(
  path: string,
  env: GatewayClusterEnv,
  init: RequestInit = {},
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }> {
  const core = await resolveDownstreamTarget("core", env);
  if ((!core.baseUrl && !core.binding) || !core.token) {
    return { ok: false, status: 503, data: null };
  }
  try {
    const endpoint = new URL(path, core.baseUrl ?? "https://core.internal");
    const headers = new Headers(init.headers);
    headers.set("x-dinqor-service-token", core.token);
    if (init.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const response = await fetchWithServiceBinding(core.binding, endpoint, {
      ...init,
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
    const payload: unknown = await response.json().catch(() => null);
    const data =
      isRecord(payload) && isRecord(payload.data)
        ? payload.data
        : isRecord(payload)
          ? payload
          : null;
    return { ok: response.ok, status: response.status, data };
  } catch {
    return { ok: false, status: 502, data: null };
  }
}

// Only the Gateway policy is replicated. No shared secrets or user records belong here.
const POLICY_KEYS = ["CORS_ALLOWED_ORIGINS", "GATEWAY_RATE_LIMIT_ENABLED", "GATEWAY_SOFT_RATE_LIMIT_PER_MINUTE",
  "GATEWAY_MAINTENANCE_MESSAGE", "GATEWAY_MAINTENANCE_SERVICES"];
const MAX_POLICY_AGE = 24 * 60 * 60 * 1000;

function checkedPolicy(revision: number, input: unknown) {
  if (!Number.isSafeInteger(revision) || revision < 0 || !isRecord(input)) throw new Error("Invalid policy revision");
  const values: Record<string, string> = {};
  for (const key of POLICY_KEYS) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "string") throw new Error("Invalid policy value");
    values[key] = value;
  }
  if (!values.CORS_ALLOWED_ORIGINS?.trim() || revision === 0) throw new Error("Gateway policy not initialized");
  const rate = values.GATEWAY_RATE_LIMIT_ENABLED;
  const limit = values.GATEWAY_SOFT_RATE_LIMIT_PER_MINUTE;
  if (rate && !["true", "false"].includes(rate)) throw new Error("Invalid rate policy");
  if (limit && (!/^\d+$/.test(limit) || Number(limit) < 10 || Number(limit) > 60000)) throw new Error("Invalid rate limit");
  if (values.GATEWAY_MAINTENANCE_SERVICES) {
    const rules: unknown = JSON.parse(values.GATEWAY_MAINTENANCE_SERVICES);
    if (!isRecord(rules)) throw new Error("Invalid governance");
    for (const rule of Object.values(rules)) {
      if (typeof rule === "boolean") continue;
      if (!isRecord(rule) || (rule.maintenance !== undefined && typeof rule.maintenance !== "boolean") ||
          (rule.upstreamUrlOverride !== undefined && (typeof rule.upstreamUrlOverride !== "string" || !parseHttpsOriginUrl(rule.upstreamUrlOverride)))) {
        throw new Error("Invalid governance rule");
      }
    }
  }
  return values;
}

async function readAuthoritativePolicy(env: GatewayClusterEnv) {
  const result = await fetchCoreInternalJson("/internal/admin/cluster-settings/gateway", env);
  if (!result.ok || !result.data || result.data.enabled !== true || result.data.scope !== "gateway" || typeof result.data.revision !== "number") throw new Error("Gateway policy source unavailable");
  const revision = result.data.revision;
  const values = checkedPolicy(revision, result.data.values);
  return { revision, values };
}

export async function syncGatewayPolicy(env: GatewayClusterEnv): Promise<void> {
  const db = env.GATEWAY_CONFIG_DB;
  if (!db) throw new Error("Missing Gateway policy store");
  const {revision, values} = await readAuthoritativePolicy(env);
  const write = await db.prepare(`INSERT INTO gateway_policy(id,revision,policy,verified_at) VALUES(1,?,?,?)
    ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,policy=excluded.policy,verified_at=excluded.verified_at
    WHERE excluded.revision > gateway_policy.revision OR
      (excluded.revision = gateway_policy.revision AND excluded.policy = gateway_policy.policy)`)
    .bind(revision, JSON.stringify(values), Date.now()).run();
  if (!write.meta.changes) throw new Error("Rejected outdated or inconsistent Gateway policy");
  dynamicConfigCache.delete(cacheNamespace(env));
}

const retryPolicyAfter = new WeakMap<D1Binding, number>();

function cacheVerifiedPolicy(ns: string, config: GatewayDynamicConfig, expiresAt: number) {
  const previous = dynamicConfigCache.get(ns)?.config;
  if (previous && (previous.revision > config.revision || (previous.revision === config.revision &&
      JSON.stringify(previous) !== JSON.stringify(config)))) throw new Error("Inconsistent Gateway policy");
  dynamicConfigCache.set(ns, { config, refreshing: false, expiresAt });
  return config;
}

async function localPolicy(env: GatewayClusterEnv): Promise<GatewayDynamicConfig> {
  const db = env.GATEWAY_CONFIG_DB;
  if (!db) throw new Error("Missing Gateway policy store");
  const ns = cacheNamespace(env);
  const hit = dynamicConfigCache.get(ns);
  if (hit && hit.expiresAt > Date.now()) return hit.config;
  let row: { revision: number; policy: string; verified_at: number } | null;
  try {
    row = await db.prepare("SELECT revision,policy,verified_at FROM gateway_policy WHERE id=1")
      .first<{revision: number; policy: string; verified_at: number}>();
  } catch (error) {
    // Only a failed read may use the authenticated publication source. Missing,
    // expired or invalid snapshots still fail closed; never use env defaults.
    if (!env.CORE_SERVICE || (retryPolicyAfter.get(db) ?? 0) > Date.now()) throw error;
    try {
      const {revision, values} = await readAuthoritativePolicy(env);
      const config = parseDynamicConfigFromValues(revision, values);
      return cacheVerifiedPolicy(ns, config, Date.now() + CONFIG_CACHE_TTL_MS);
    } catch (failure) {
      // Do not send every request to the control plane during a dual outage.
      retryPolicyAfter.set(db, Date.now() + 5000);
      throw failure;
    }
  }
  if (!row || !Number.isSafeInteger(row.verified_at) || row.verified_at > Date.now() + 60_000 || row.verified_at + MAX_POLICY_AGE <= Date.now()) {
    throw new Error("Gateway policy missing or expired");
  }
  const config = parseDynamicConfigFromValues(row.revision, checkedPolicy(row.revision, JSON.parse(row.policy)));
  return cacheVerifiedPolicy(ns, config, Math.min(row.verified_at + MAX_POLICY_AGE, Date.now() + LOCAL_POLICY_CACHE_TTL_MS));
}

export async function refreshGatewayDynamicConfig(
  env: GatewayClusterEnv,
): Promise<GatewayDynamicConfig> {
  if (env.GATEWAY_CONFIG_MODE === "local") return localPolicy(env);
  const ns = cacheNamespace(env);
  const res = await fetchCoreInternalJson(
    "/internal/admin/cluster-settings/gateway",
    env,
  );
  if (res.ok && res.data && isRecord(res.data.values)) {
    const config = parseDynamicConfigFromValues(
      Number(res.data.revision ?? 0),
      res.data.values,
    );
    dynamicConfigCache.set(ns, {
      expiresAt: Date.now() + CONFIG_CACHE_TTL_MS,
      refreshing: false,
      config,
    });
    return config;
  }
  const fallback =
    dynamicConfigCache.get(ns)?.config ?? { revision: 0, governance: {} };
  dynamicConfigCache.set(ns, {
    expiresAt: Date.now() + CONFIG_CACHE_TTL_MS,
    refreshing: false,
    config: fallback,
  });
  return fallback;
}

/** Load managed policy before the first request so CORS never needs an env fallback. */
export async function resolveGatewayDynamicConfig(env: GatewayClusterEnv): Promise<GatewayDynamicConfig> {
  if (env.GATEWAY_CONFIG_MODE === "local") return localPolicy(env);
  const entry = dynamicConfigCache.get(cacheNamespace(env));
  return entry && entry.expiresAt > Date.now() ? entry.config : refreshGatewayDynamicConfig(env);
}

/** Reads cached dynamic Gateway config synchronously and refreshes asynchronously when ctx is provided. */
export function currentGatewayDynamicConfig(
  env: GatewayClusterEnv,
  context?: WorkerExecutionContextLike,
): GatewayDynamicConfig {
  const ns = cacheNamespace(env);
  const entry = dynamicConfigCache.get(ns);
  const now = Date.now();
  if (entry && entry.expiresAt > now) {
    return entry.config;
  }
  if (context?.waitUntil && (!entry || !entry.refreshing)) {
    if (entry) entry.refreshing = true;
    else {
      dynamicConfigCache.set(ns, {
        expiresAt: now + 5_000,
        refreshing: true,
        config: { revision: 0, governance: {} },
      });
    }
    context.waitUntil(refreshGatewayDynamicConfig(env).catch(() => {}));
  }
  return entry?.config ?? { revision: 0, governance: {} };
}

export function checkSoftRateLimit(
  key: string,
  limitPerMinute: number | undefined,
): boolean {
  if (!limitPerMinute || limitPerMinute < 10) return true;
  const currentMinute = Math.floor(Date.now() / 60_000);
  if (softRateBuckets.size > 4096) {
    for (const [k, v] of softRateBuckets) {
      if (v.windowMinute < currentMinute) softRateBuckets.delete(k);
    }
  }
  const slot = softRateBuckets.get(key);
  if (!slot || slot.windowMinute !== currentMinute) {
    softRateBuckets.set(key, { windowMinute: currentMinute, count: 1 });
    return true;
  }
  if (slot.count >= limitPerMinute) return false;
  slot.count += 1;
  return true;
}

export function recordGatewayTraffic(
  sample: {
    service: string;
    method: string;
    routePattern: string;
    status: number;
    latencyMs: number;
    traceId: string;
    requestId?: string;
    path?: string;
    userId?: number | null;
    clientIp?: string;
    userAgent?: string;
    errorReason?: string;
    message?: string;
  },
  env: GatewayClusterEnv,
  context?: WorkerExecutionContextLike,
): void {
  const now = new Date();
  const minuteUtc = `${now.toISOString().slice(0, 16)}:00Z`;
  const bucketKey = `${minuteUtc}|${sample.service}`;
  let bucket = pendingBuckets.get(bucketKey);
  if (!bucket) {
    if (pendingBuckets.size > 512) pendingBuckets.clear();
    bucket = {
      minuteUtc,
      service: sample.service,
      requests: 0,
      status2xx: 0,
      status4xx: 0,
      status5xx: 0,
      totalLatencyMs: 0,
      maxLatencyMs: 0,
    };
    pendingBuckets.set(bucketKey, bucket);
  }
  bucket.requests += 1;
  if (sample.status >= 500) bucket.status5xx += 1;
  else if (sample.status >= 400) bucket.status4xx += 1;
  else bucket.status2xx += 1;
  bucket.totalLatencyMs += sample.latencyMs;
  if (sample.latencyMs > bucket.maxLatencyMs) {
    bucket.maxLatencyMs = sample.latencyMs;
  }
  pendingRequestTotal += 1;

  if (sample.status >= 500 && pendingErrors.length < 40) {
    pendingErrors.push({
      occurredAt: now.toISOString(),
      traceId: sample.traceId,
      service: sample.service,
      method: sample.method,
      routePattern: sample.routePattern,
      status: sample.status,
      latencyMs: Math.round(sample.latencyMs * 10) / 10,
      reason: sample.errorReason ?? `http_${sample.status}`,
    });
  }

  const isLoggable =
    (sample.status >= 400 || sample.latencyMs >= SLOW_REQUEST_THRESHOLD_MS) &&
    pendingLogs.length < 60;
  if (isLoggable) {
    pendingLogs.push({
      occurredAt: now.toISOString(),
      level: sample.status >= 500 ? "ERROR" : "WARN",
      service: sample.service,
      method: sample.method,
      path: sample.path || sample.routePattern,
      routePattern: sample.routePattern,
      status: sample.status,
      latencyMs: Math.round(sample.latencyMs * 10) / 10,
      traceId: sample.traceId,
      requestId: sample.requestId ?? "",
      userId: sample.userId ?? null,
      clientIp: sample.clientIp ?? "",
      userAgent: sample.userAgent ?? "",
      message: sample.message || sample.errorReason || `HTTP ${sample.status}`,
    });
  }

  const elapsed = now.getTime() - lastTrafficFlushMs;
  if (
    context?.waitUntil &&
    !flushInFlight &&
    (pendingRequestTotal >= FLUSH_BATCH_THRESHOLD ||
      elapsed >= FLUSH_INTERVAL_MS ||
      (sample.status >= 500 && elapsed >= 30_000))
  ) {
    context.waitUntil(flushGatewayTraffic(env).catch(() => {}));
  }
}

export async function flushGatewayTraffic(env: GatewayClusterEnv): Promise<void> {
  if (
    flushInFlight ||
    (pendingBuckets.size === 0 && pendingErrors.length === 0 && pendingLogs.length === 0)
  ) {
    return;
  }
  flushInFlight = true;
  const buckets = [...pendingBuckets.values()];
  const errors = pendingErrors.splice(0, pendingErrors.length);
  const logs = pendingLogs.splice(0, pendingLogs.length);
  pendingBuckets.clear();
  pendingRequestTotal = 0;
  lastTrafficFlushMs = Date.now();

  try {
    // Run independently: a Core/D1 failure must not suppress incident samples.
    // Even a partially configured remote sink cannot silently resume raw Core logging.
    const remote = Boolean(env.ADMIN_LOG_URL || env.LOG_WRITER_TOKEN);
    await Promise.all([
      remote ? sendLogSamples(env, logs) : undefined,
      fetchCoreInternalJson("/internal/admin/gateway-traffic/ingest", env, {
        method: "POST",
        body: JSON.stringify({ buckets, errors, logs: remote ? [] : logs }),
      }),
    ]);
  } finally {
    flushInFlight = false;
  }
}

export async function fanoutSharedSettings(
  revision: number,
  values: Record<string, unknown>,
  env: GatewayClusterEnv,
): Promise<Record<string, "ok" | "unconfigured" | "failed">> {
  const entries = await Promise.all(
    SHARED_SYNC_TARGETS.map(async (target) => {
      const dest = await resolveDownstreamTarget(target, env);
      if ((!dest.baseUrl && !dest.binding) || !dest.token) {
        return [target, "unconfigured"] as const;
      }
      try {
        const endpoint = new URL(
          "/internal/admin/shared-runtime-settings",
          dest.baseUrl ?? `https://${target}.internal`,
        );
        const res = await fetchWithServiceBinding(dest.binding, endpoint, {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            "x-dinqor-service-token": dest.token,
          },
          body: JSON.stringify({ revision, values }),
          redirect: "manual",
          signal: AbortSignal.timeout(5_000),
        });
        return [target, res.ok ? "ok" : "failed"] as const;
      } catch {
        return [target, "failed"] as const;
      }
    }),
  );
  return Object.fromEntries(entries);
}

async function probeWorkerService(
  service: DownstreamServiceName,
  env: GatewayClusterEnv,
  overrideUrl?: string,
) {
  const dest = await resolveDownstreamTarget(service, env, overrideUrl);
  const transport = dest.binding ? ("service_binding" as const) : dest.baseUrl ? ("https" as const) : ("unconfigured" as const);
  const endpointHost = dest.binding ? null : dest.baseUrl ? dest.baseUrl.host : null;
  if ((!dest.baseUrl && !dest.binding) || !dest.token) {
    return {
      status: "unconfigured" as const,
      latencyMs: null,
      database: "unknown",
      appliedMigrations: null,
      runtimeSettings: null,
      redis: null,
      transport,
      endpointHost,
      bootstrap: {
        serviceAuthReady: Boolean(dest.token),
        masterKeyConfigured: false,
        jwtSecretReady: false,
      },
    };
  }
  const started = performance.now();
  try {
    const endpoint = new URL(
      "/internal/admin/diagnostics",
      dest.baseUrl ?? `https://${service}.internal`,
    );
    const response = await fetchWithServiceBinding(dest.binding, endpoint, {
      method: "GET",
      headers: { "x-dinqor-service-token": dest.token },
      redirect: "manual",
      signal: AbortSignal.timeout(3_500),
    });
    const latencyMs = Math.round((performance.now() - started) * 10) / 10;
    const body: unknown = await response.json().catch(() => null);
    if (isRecord(body)) {
      return {
        status: response.ok ? ("ready" as const) : ("degraded" as const),
        latencyMs,
        database: typeof body.database === "string" ? body.database : "unknown",
        appliedMigrations:
          typeof body.appliedMigrations === "number"
            ? body.appliedMigrations
            : null,
        runtimeSettings: isRecord(body.runtimeSettings)
          ? body.runtimeSettings
          : null,
        redis: isRecord(body.redis) ? body.redis : null,
        transport,
        endpointHost,
        bootstrap: isRecord(body.bootstrap) ? body.bootstrap : null,
      };
    }
    return {
      status: response.ok ? ("ready" as const) : ("unavailable" as const),
      latencyMs,
      database: "unknown",
      appliedMigrations: null,
      runtimeSettings: null,
      redis: null,
      transport,
      endpointHost,
      bootstrap: null,
    };
  } catch {
    return {
      status: "unavailable" as const,
      latencyMs: Math.round((performance.now() - started) * 10) / 10,
      database: "unavailable",
      appliedMigrations: null,
      runtimeSettings: null,
      redis: null,
      transport,
      endpointHost,
      bootstrap: null,
    };
  }
}

async function probeExternalServices(env: GatewayClusterEnv): Promise<Record<string, Record<string, unknown>>> {
  const dest = await resolveDownstreamTarget("agent", env);
  if ((!dest.baseUrl && !dest.binding) || !dest.token) return {};
  try {
    const response = await fetchWithServiceBinding(dest.binding, new URL("/internal/admin/external-diagnostics", dest.baseUrl ?? "https://agent.internal"), {
      headers: { "x-dinqor-service-token": dest.token }, redirect: "manual", signal: AbortSignal.timeout(7_000),
    });
    const body: unknown = await response.json();
    if (!response.ok || !isRecord(body) || !isRecord(body.services)) return {};
    return Object.fromEntries(Object.entries(body.services).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1])));
  } catch { return {}; }
}

interface TopologyServiceLike {
  name: string;
  workerName: string;
  kind: string;
  hasDatabase: boolean;
  databaseName: string | null;
  placementRegion: string | null;
  health: Record<string, unknown>;
  governance?: {
    maintenance?: boolean;
    upstreamUrlOverride?: string | null;
  };
}

function inferServerProvider(host: string): "cloudflare" | "aliyun" | "local" | "external_server" {
  const lower = host.toLowerCase();
  if (lower.startsWith("localhost") || lower.startsWith("127.0.0.1")) return "local";
  if (lower.endsWith(".workers.dev")) return "cloudflare";
  if (lower.endsWith(".aliyuncs.com")) return "aliyun";
  return "external_server";
}

function workersDevAccountHost(host: string): string {
  const parts = host.toLowerCase().split(".");
  if (parts.length >= 4 && parts[parts.length - 2] === "workers" && parts[parts.length - 1] === "dev") {
    return parts.slice(-3).join(".");
  }
  return host.toLowerCase();
}

function summarizeServerStatus(statuses: string[]): string {
  if (statuses.length === 0) return "unknown";
  if (statuses.every((s) => s === "ready")) return "ready";
  if (statuses.every((s) => s === "unconfigured")) return "unconfigured";
  if (statuses.some((s) => s === "ready")) return "degraded";
  if (statuses.some((s) => s === "maintenance")) return "maintenance";
  if (statuses.some((s) => s === "degraded")) return "degraded";
  return "unavailable";
}

function buildTopologyInfrastructure(services: TopologyServiceLike[]) {
  const serverBuckets = new Map<
    string,
    {
      id: string;
      kind: "cloudflare_primary" | "cloudflare_account" | "external_server" | "local" | "unconfigured";
      provider: "cloudflare" | "aliyun" | "local" | "external_server";
      host: string | null;
      transport: string;
      regions: Set<string>;
      services: Array<{
        name: string;
        workerName: string;
        kind: string;
        status: string;
        latencyMs: number | null;
      }>;
      databases: Array<{
        id: string;
        name: string;
        engine: string;
        ownerService: string;
        status: string;
        appliedMigrations: number | null;
      }>;
      hostMetrics: Record<string, unknown> | null;
    }
  >();

  const ensureBucket = (
    id: string,
    meta: {
      kind: "cloudflare_primary" | "cloudflare_account" | "external_server" | "local" | "unconfigured";
      provider: "cloudflare" | "aliyun" | "local" | "external_server";
      host: string | null;
      transport: string;
    },
  ) => {
    let bucket = serverBuckets.get(id);
    if (!bucket) {
      bucket = {
        id,
        ...meta,
        regions: new Set<string>(),
        services: [],
        databases: [],
        hostMetrics: null,
      };
      serverBuckets.set(id, bucket);
    }
    return bucket;
  };

  const databases: Array<{
    id: string;
    name: string;
    engine: string;
    ownerService: string;
    status: string;
    appliedMigrations: number | null;
    latencyMs: number | null;
  }> = [];

  const redis: Array<{
    id: string;
    ownerService: string;
    provider: string;
    endpointHost: string | null;
    status: string;
    latencyMs: number | null;
    checkedAt: string | null;
    usage: string[];
  }> = [];

  for (const svc of services) {
    const status = typeof svc.health.status === "string" ? svc.health.status : "unknown";
    const latencyMs = typeof svc.health.latencyMs === "number" ? svc.health.latencyMs : null;
    const endpointHost = typeof svc.health.endpointHost === "string" && svc.health.endpointHost.trim()
      ? svc.health.endpointHost.trim()
      : null;
    const transport = typeof svc.health.transport === "string" ? svc.health.transport : "unknown";

    let bucket;
    if (svc.kind === "gateway" || (svc.kind === "worker" && transport === "service_binding")) {
      bucket = ensureBucket("cloudflare:primary", {
        kind: "cloudflare_primary",
        provider: "cloudflare",
        host: null,
        transport: "service_binding",
      });
    } else if (svc.kind === "worker") {
      if (endpointHost) {
        const provider = inferServerProvider(endpointHost);
        if (provider === "local") {
          bucket = ensureBucket("local:workers", {
            kind: "local",
            provider: "local",
            host: endpointHost,
            transport: "https",
          });
        } else {
          const accountHost = endpointHost.toLowerCase().endsWith(".workers.dev")
            ? workersDevAccountHost(endpointHost)
            : endpointHost.toLowerCase();
          bucket = ensureBucket(`cloudflare:${accountHost}`, {
            kind: "cloudflare_account",
            provider: "cloudflare",
            host: accountHost,
            transport: "https",
          });
        }
      } else {
        bucket = ensureBucket("cloudflare:primary", {
          kind: "cloudflare_primary",
          provider: "cloudflare",
          host: null,
          transport,
        });
      }
    } else {
      if (endpointHost) {
        const provider = inferServerProvider(endpointHost);
        bucket = ensureBucket(`server:${endpointHost.toLowerCase()}`, {
          kind: provider === "local" ? "local" : "external_server",
          provider,
          host: endpointHost,
          transport: "https",
        });
      } else {
        bucket = ensureBucket("server:unconfigured", {
          kind: "unconfigured",
          provider: "external_server",
          host: null,
          transport: "unconfigured",
        });
      }
    }

    if (svc.placementRegion) {
      bucket.regions.add(svc.placementRegion);
    }
    bucket.services.push({
      name: svc.name,
      workerName: svc.workerName,
      kind: svc.kind,
      status,
      latencyMs,
    });

    if (isRecord(svc.health.hostMetrics) && !bucket.hostMetrics) {
      bucket.hostMetrics = svc.health.hostMetrics;
    }

    if (svc.hasDatabase) {
      const dbStatus = typeof svc.health.database === "string" ? svc.health.database : "unknown";
      const appliedMigrations = typeof svc.health.appliedMigrations === "number"
        ? svc.health.appliedMigrations
        : null;
      const dbEntry = {
        id: `db:${svc.name}`,
        name: svc.databaseName || svc.name,
        engine: svc.kind === "external" ? (svc.databaseName || "SQLite") : "Cloudflare D1",
        ownerService: svc.name,
        status: dbStatus,
        appliedMigrations,
        latencyMs,
      };
      databases.push(dbEntry);
      bucket.databases.push({
        id: dbEntry.id,
        name: dbEntry.name,
        engine: dbEntry.engine,
        ownerService: dbEntry.ownerService,
        status: dbEntry.status,
        appliedMigrations: dbEntry.appliedMigrations,
      });
    }

    if (isRecord(svc.health.redis)) {
      const r = svc.health.redis;
      redis.push({
        id: `redis:${svc.name}`,
        ownerService: svc.name,
        provider: typeof r.provider === "string" ? r.provider : "none",
        endpointHost: typeof r.endpointHost === "string" ? r.endpointHost : null,
        status: typeof r.status === "string" ? r.status : "unknown",
        latencyMs: typeof r.latencyMs === "number" ? r.latencyMs : null,
        checkedAt: typeof r.checkedAt === "string" ? r.checkedAt : null,
        usage: Array.isArray(r.usage) ? r.usage.filter((item): item is string => typeof item === "string") : [],
      });
    }
  }

  const servers = [...serverBuckets.values()].map((bucket) => {
    const latencies = bucket.services
      .map((s) => s.latencyMs)
      .filter((v): v is number => typeof v === "number");
    const avgLatencyMs = latencies.length > 0
      ? Math.round((latencies.reduce((acc, v) => acc + v, 0) / latencies.length) * 10) / 10
      : null;
    const readyCount = bucket.services.filter((s) => s.status === "ready").length;
    return {
      id: bucket.id,
      kind: bucket.kind,
      provider: bucket.provider,
      host: bucket.host,
      transport: bucket.transport,
      regions: [...bucket.regions],
      status: summarizeServerStatus(bucket.services.map((s) => s.status)),
      serviceCount: bucket.services.length,
      readyServiceCount: readyCount,
      databaseCount: bucket.databases.length,
      avgLatencyMs,
      services: bucket.services,
      databases: bucket.databases,
      hostMetrics: bucket.hostMetrics,
    };
  });

  return {
    servers,
    databases,
    redis,
  };
}

export async function handleGatewayTopologyRequest(
  env: GatewayClusterEnv,
): Promise<Response> {
  await flushGatewayTraffic(env).catch(() => {});
  const dynamicConfig = await refreshGatewayDynamicConfig(env);

  const [probes, trafficRes, sharedRes, externalProbes] = await Promise.all([
    Promise.all(
      DOWNSTREAM_SERVICES.map(async (svc) => [
        svc,
        await probeWorkerService(
          svc,
          env,
          dynamicConfig.governance[svc]?.upstreamUrlOverride,
        ),
      ] as const),
    ),
    fetchCoreInternalJson("/internal/admin/gateway-traffic/report?hours=24", env),
    fetchCoreInternalJson("/internal/admin/cluster-settings/shared", env),
    probeExternalServices(env),
  ]);

  const probeMap = Object.fromEntries(probes);
  const byServiceTraffic = new Map<string, Record<string, unknown>>();
  if (trafficRes.ok && trafficRes.data && Array.isArray(trafficRes.data.byService)) {
    for (const row of trafficRes.data.byService) {
      if (isRecord(row) && typeof row.service === "string") {
        byServiceTraffic.set(row.service, row);
      }
    }
  }

  const jwtReady = Boolean(
    env.JWT_SECRET && new TextEncoder().encode(env.JWT_SECRET).byteLength >= 32,
  );
  const clusterSecretReady = Boolean(
    env.CLUSTER_INTERNAL_SECRET &&
      new TextEncoder().encode(env.CLUSTER_INTERNAL_SECRET).byteLength >= 32,
  );

  const services = SERVICE_CATALOG.map((item) => {
    if (item.name === "gateway") {
      return {
        ...item,
        health: {
          status: jwtReady ? "ready" : "degraded",
          latencyMs: 0,
          database: "none",
          appliedMigrations: null,
          runtimeSettings: {
            enabled: true,
            encryptionReady: true,
            revision: dynamicConfig.revision,
            sharedRevision: Number(sharedRes.data?.revision ?? 0),
          },
          bootstrap: {
            serviceAuthReady: clusterSecretReady || Boolean(env.CORE_SERVICE_TOKEN),
            masterKeyConfigured: clusterSecretReady,
            jwtSecretReady: jwtReady,
          },
        },
        governance: {
          maintenance: false,
          maintenanceMessage: dynamicConfig.defaultMaintenanceMessage ?? null,
          upstreamUrlOverride: null,
        },
        traffic24h: trafficRes.data?.summary ?? null,
      };
    }

    if (item.kind === "external") {
      return {
        ...item,
        health: {
          status: "unknown",
          latencyMs: null,
          database: item.hasDatabase ? "unknown" : "none",
          appliedMigrations: null,
          runtimeSettings: null,
          bootstrap: null,
          ...externalProbes[item.name],
        },
        governance: {
          maintenance: false,
          maintenanceMessage: null,
          upstreamUrlOverride: null,
        },
        traffic24h: null,
      };
    }

    const svc = item.name as DownstreamServiceName;
    const rule = dynamicConfig.governance[svc] ?? {};
    const probe = probeMap[svc];
    return {
      ...item,
      health: {
        ...probe,
        status: rule.maintenance ? "maintenance" : probe.status,
      },
      governance: {
        maintenance: Boolean(rule.maintenance),
        maintenanceMessage: rule.maintenanceMessage ?? null,
        upstreamUrlOverride: svc === "agent" && hasWriterPin(env) ? null : rule.upstreamUrlOverride ?? null,
      },
      traffic24h: byServiceTraffic.get(svc) ?? {
        service: svc,
        requests: 0,
        status2xx: 0,
        status4xx: 0,
        status5xx: 0,
        avgLatencyMs: 0,
        maxLatencyMs: 0,
      },
    };
  });

  const readyCount = services.filter(
    (s) => s.health.status === "ready",
  ).length;
  const maintenanceCount = services.filter((s) => s.governance.maintenance).length;
  const infrastructure = buildTopologyInfrastructure(services);

  return adminSuccess({
    generatedAt: new Date().toISOString(),
    summary: {
      totalServices: services.length,
      workerServices: DOWNSTREAM_SERVICES.length + 1,
      readyServices: readyCount,
      maintenanceServices: maintenanceCount,
      publicRouteCount: ROUTES.length,
      sharedRevision: Number(sharedRes.data?.revision ?? 0),
      gatewayRevision: dynamicConfig.revision,
      totalServers: infrastructure.servers.length,
      readyServers: infrastructure.servers.filter((s) => s.status === "ready").length,
      totalDatabases: infrastructure.databases.length,
      readyDatabases: infrastructure.databases.filter((d) => d.status === "ok").length,
      totalRedis: infrastructure.redis.length,
      readyRedis: infrastructure.redis.filter((r) => r.status === "ready").length,
    },
    services,
    infrastructure,
  });
}

export async function handleGatewayTrafficReportRequest(
  request: Request,
  env: GatewayClusterEnv,
): Promise<Response> {
  await flushGatewayTraffic(env).catch(() => {});
  const url = new URL(request.url);
  const hours = Number(url.searchParams.get("hours") ?? 24);
  const safeHours = [1, 6, 24, 168].includes(hours) ? hours : 24;
  const report = await fetchCoreInternalJson(
    `/internal/admin/gateway-traffic/report?hours=${safeHours}`,
    env,
  );
  if (!report.ok || !report.data) {
    return apiError(503, "集群配置中心暂不可用");
  }

  const routesByService = Object.fromEntries(
    DOWNSTREAM_SERVICES.map((svc) => [
      svc,
      ROUTES.filter((r) => r.service === svc).map((r) => ({
        method: r.method,
        path: r.path,
      })),
    ]),
  );

  return adminSuccess({
    ...report.data,
    routesByService,
  });
}

export async function handleServiceGovernanceUpdateRequest(
  request: Request,
  targetService: string,
  operatorId: number,
  env: GatewayClusterEnv,
): Promise<Response> {
  if (!DOWNSTREAM_SERVICES.includes(targetService as DownstreamServiceName)) {
    return apiError(404, "目标服务不存在");
  }
  const svc = targetService as DownstreamServiceName;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError(400, "请求内容格式不正确");
  }
  if (!isRecord(body)) return apiError(400, "请求内容格式不正确");

  const maintenance =
    body.maintenance === undefined ? undefined : body.maintenance;
  if (maintenance !== undefined && typeof maintenance !== "boolean") {
    return apiError(400, "请求内容格式不正确");
  }
  const maintenanceMessage =
    typeof body.maintenanceMessage === "string"
      ? body.maintenanceMessage.trim()
      : undefined;
  if (maintenanceMessage && maintenanceMessage.length > 200) {
    return apiError(400, "请求内容格式不正确");
  }
  const upstreamUrlOverride =
    typeof body.upstreamUrlOverride === "string"
      ? body.upstreamUrlOverride.trim()
      : undefined;
  if (svc === "agent" && hasWriterPin(env) && upstreamUrlOverride) {
    return apiError(409, "Agent 写入端由部署配置固定，不能通过服务治理切换");
  }
  if (upstreamUrlOverride && !parseHttpsOriginUrl(upstreamUrlOverride)) {
    return apiError(400, "上游服务地址必须使用无凭据的 HTTPS 协议");
  }

  const currentRes = await fetchCoreInternalJson(
    "/internal/admin/cluster-settings/gateway",
    env,
  );
  if (!currentRes.ok || !currentRes.data) {
    return apiError(503, "集群配置中心暂不可用");
  }
  const currentRevision = Number(currentRes.data.revision ?? 0);
  const currentValues = isRecord(currentRes.data.values)
    ? currentRes.data.values
    : {};
  const existingConfig = parseDynamicConfigFromValues(
    currentRevision,
    currentValues,
  );
  const nextGovernance: Record<string, ServiceGovernanceRule> = {
    ...existingConfig.governance,
  };
  const previousRule = nextGovernance[svc] ?? {};
  const updatedRule: ServiceGovernanceRule = {
    maintenance: maintenance ?? Boolean(previousRule.maintenance),
    ...(maintenanceMessage !== undefined
      ? maintenanceMessage
        ? { maintenanceMessage }
        : {}
      : previousRule.maintenanceMessage
        ? { maintenanceMessage: previousRule.maintenanceMessage }
        : {}),
    ...(upstreamUrlOverride !== undefined
      ? upstreamUrlOverride
        ? { upstreamUrlOverride }
        : {}
      : previousRule.upstreamUrlOverride
        ? { upstreamUrlOverride: previousRule.upstreamUrlOverride }
        : {}),
  };
  if (
    !updatedRule.maintenance &&
    !updatedRule.maintenanceMessage &&
    !updatedRule.upstreamUrlOverride
  ) {
    delete nextGovernance[svc];
  } else {
    nextGovernance[svc] = updatedRule;
  }

  const saveRes = await fetchCoreInternalJson(
    "/internal/admin/cluster-settings/gateway",
    env,
    {
      method: "PUT",
      body: JSON.stringify({
        revision: currentRevision,
        operator: operatorId,
        values: {
          GATEWAY_MAINTENANCE_SERVICES: JSON.stringify(nextGovernance),
        },
        reset: [],
      }),
    },
  );
  if (!saveRes.ok || !saveRes.data) {
    return apiError(
      saveRes.status === 409 ? 409 : 503,
      saveRes.status === 409
        ? "Runtime settings changed; refresh before saving"
        : "集群配置中心暂不可用",
    );
  }

  const rawValues = isRecord(saveRes.data.rawValues)
    ? saveRes.data.rawValues
    : { ...currentValues, GATEWAY_MAINTENANCE_SERVICES: JSON.stringify(nextGovernance) };
  const nextConfig = parseDynamicConfigFromValues(
    Number(saveRes.data.revision ?? currentRevision + 1),
    rawValues,
  );
  if (env.GATEWAY_CONFIG_MODE === "local") {
    await syncGatewayPolicy(env).catch(() => console.warn("gateway.policy.sync-deferred"));
  } else dynamicConfigCache.set(cacheNamespace(env), {
    expiresAt: Date.now() + CONFIG_CACHE_TTL_MS,
    refreshing: false,
    config: nextConfig,
  });

  return adminSuccess({
    service: svc,
    revision: nextConfig.revision,
    governance: svc === "agent" && hasWriterPin(env)
      ? { maintenance: false, maintenanceMessage: null, ...nextConfig.governance[svc], upstreamUrlOverride: null }
      : nextConfig.governance[svc] ?? { maintenance: false, maintenanceMessage: null, upstreamUrlOverride: null },
  });
}

export async function handleSharedSyncCommand(
  env: GatewayClusterEnv,
): Promise<Response> {
  const sharedRes = await fetchCoreInternalJson(
    "/internal/admin/cluster-settings/shared",
    env,
  );
  if (!sharedRes.ok || !sharedRes.data) {
    return apiError(503, "集群配置中心暂不可用");
  }
  const revision = Number(sharedRes.data.revision ?? 0);
  const values = isRecord(sharedRes.data.values) ? sharedRes.data.values : {};
  const syncResults = await fanoutSharedSettings(revision, values, env);
  return adminSuccess({ revision, syncResults });
}

export const WORKSPACE_HTTPS_ORIGINS = [
  "https://lyraora.com",
  "https://www.lyraora.com",
  "https://dinqor.cn",
  "https://app.dsircity.top",
  "https://xiaodongding.dpdns.org",
  "https://xiaod.dpdns.org",
] as const;
const CANONICAL_GATEWAY_ORIGINS = [
  ...WORKSPACE_HTTPS_ORIGINS,
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
] as const;

const CANONICAL_SHARED_DEFAULTS: Record<string, string> = {
  ALIYUN_OSS_ENDPOINT: "oss-cn-beijing.aliyuncs.com",
  ALIYUN_OSS_REGION: "cn-beijing",
  ALIYUN_OSS_BUCKET: "dinqor",
  MAIL_FROM: "noreply@mail.dinqor.cn",
};

const CANONICAL_SERVICE_DEFAULTS: Record<DownstreamServiceName, Record<string, string>> = {
  core: {
    ...BILLING_DEFAULTS,
    ADMIN_MODEL_GATEWAY_ENABLED: "true",
    BLOG_AGENT_WEB_SEARCH_ENABLED: "false",
    RECITATION_ENABLED: "false",
    RECITATION_MAX_AUDIO_BYTES: "20971520",
    RECITATION_WORKER_BATCH_SIZE: "10",
    RECITATION_STALE_CLAIM_SECONDS: "120",
    RECITATION_OSS_OBJECT_PREFIX: "recitations",
    ALIYUN_PNVS_ENABLED: "false",
  },
  agent: {
    AGENT_OSS_OBJECT_PREFIX: "agent-attachments",
    AGENT_GENERATED_MEDIA_OSS_PREFIX: "photos/blog",
    AGENT_MEDIA_PUBLIC_BASE_URL: "https://api.xiaodongding.dpdns.org/api/public/blog/media",
    AGENT_MCP_CLIENT_ENABLED: "false",
    PPT_RENDERER_URL: "https://api-ppt.dsircity.top",
    CODE_SANDBOX_URL: "https://api-ppt.dsircity.top",
    STORAGE_SERVICE_ENABLED: "true",
  },
  payment: {
    ALIPAY_ENABLED: "false",
    ALIPAY_REFUNDS_ENABLED: "false",
  },
  "platform-integration": {
    MAIL_FROM: "noreply@mail.dinqor.cn",
    PLATFORM_OSS_PREFIX: "platform-files",
    PLATFORM_FILE_ACCESS_URL: "/api/download",
    PLATFORM_PUBLIC_BASE_URL: "https://api.xiaodongding.dpdns.org",
    MCP_OAUTH_PUBLIC_BASE_URL: "https://api.xiaodongding.dpdns.org",
    MCP_OAUTH_FRONTEND_URL: "https://xiaod.dpdns.org",
    JUEJIN_API_BASE_URL: "https://api.juejin.cn",
    JUEJIN_DEFAULT_AID: "2608",
    JUEJIN_CATALOG_FRESHNESS_HOURS: "24",
    MCP_UNIFIED_ENABLED: "true",
    MCP_BLOG_ENABLED: "false",
    MCP_CSDN_ENABLED: "false",
    MCP_DUAL_ENABLED: "false",
    MCP_JUEJIN_ENABLED: "false",
    MCP_WECHAT_MP_ENABLED: "false",
    MCP_OAUTH_ENABLED: "true",
    PLATFORM_CSDN_PUBLISHING_ENABLED: "true",
    PLATFORM_JUEJIN_PUBLISHING_ENABLED: "true",
    PLATFORM_WECHAT_MP_PUBLISHING_ENABLED: "true",
  },
  "content-automation": {
    CONTENT_MEDIA_PUBLIC_BASE_URL: "https://api.xiaodongding.dpdns.org/api/public/blog/media",
    CONTENT_OSS_OBJECT_PREFIX: "article-content",
    CONTENT_MEDIA_OSS_OBJECT_PREFIX: "photos/blog",
    EMAIL_REMINDER_MINIMUM_LEAD_SECONDS: "30",
    EMAIL_REMINDER_DISPLAY_ZONE: "Asia/Shanghai",
  },
  "bloghtml-preview": {
    BLOG_HTML_PREVIEW_STORAGE_MODE: "oss",
    BLOG_HTML_PREVIEW_PAGE_URL_PATTERN: "https://%s.blogHTML.dinqor.cn/raw",
    BLOG_HTML_PREVIEW_FRAME_ANCESTORS:
      "https://lyraora.com https://www.lyraora.com https://dinqor.cn https://xiaod.dpdns.org https://xiaodongding.dpdns.org",
    BLOG_HTML_PREVIEW_TTL_SECONDS: "1800",
    BLOG_HTML_PREVIEW_MAX_CODE_BYTES: "262144",
    BLOG_HTML_PREVIEW_RATE_LIMIT_MAX_REQUESTS: "10",
    BLOG_HTML_PREVIEW_RATE_LIMIT_WINDOW_SECONDS: "60",
    BLOG_HTML_PREVIEW_OSS_PREFIX: "blog-html-preview",
  },
  sms: {
    HERO_SMS_ENABLED: "false",
    BEE_SMS_ENABLED: "false",
  },
};

const CANONICAL_REGISTRY_ALLOWED_HOSTS = [
  "api.xiaodongding.dpdns.org",
  "dinqor-gateway.dinqor.workers.dev",
  "dinqor-core.dinqor.workers.dev",
  "dinqor-payment.dinqor.workers.dev",
  "dinqor-platform-integration.dinqor-web.workers.dev",
  "dinqor-content-automation.dinqor-web.workers.dev",
  "dinqor-bloghtml-preview.dinqor-web.workers.dev",
  "dinqor-sms.dsirng101.workers.dev",
  "api-ppt.dsircity.top",
] as const;

const CANONICAL_REGISTRY_SERVICES = [
  {
    name: "dinqor-gateway",
    environment: "production",
    owner: "dinqor-cluster",
    description: "API Gateway Edge Worker (auto-registered)",
    healthUrl: "https://api.xiaodongding.dpdns.org/healthz",
    intervalSeconds: 1800,
    failureThreshold: 3,
  },
  {
    name: "dinqor-core",
    environment: "production",
    owner: "dinqor-cluster",
    description: "Core Identity, Billing & Config Center Worker (auto-registered)",
    healthUrl: "https://dinqor-core.dinqor.workers.dev/healthz",
    intervalSeconds: 1800,
    failureThreshold: 3,
  },
  {
    name: "dinqor-agent",
    environment: "production",
    owner: "dinqor-cluster",
    description: "AI Agent & Presentation Worker (auto-registered)",
    intervalSeconds: 1800,
    failureThreshold: 3,
  },
  {
    name: "dinqor-payment",
    environment: "production",
    owner: "dinqor-cluster",
    description: "Payment & Reconciliation Worker (auto-registered)",
    healthUrl: "https://dinqor-payment.dinqor.workers.dev/healthz",
    intervalSeconds: 1800,
    failureThreshold: 3,
  },
  {
    name: "dinqor-platform-integration",
    environment: "production",
    owner: "dinqor-cluster",
    description: "Platform & Mail Integration Worker (auto-registered)",
    healthUrl: "https://dinqor-platform-integration.dinqor-web.workers.dev/healthz",
    intervalSeconds: 1800,
    failureThreshold: 3,
  },
  {
    name: "dinqor-content-automation",
    environment: "production",
    owner: "dinqor-cluster",
    description: "Content & Scheduled Automation Worker (auto-registered)",
    healthUrl: "https://dinqor-content-automation.dinqor-web.workers.dev/healthz",
    intervalSeconds: 1800,
    failureThreshold: 3,
  },
  {
    name: "dinqor-bloghtml-preview",
    environment: "production",
    owner: "dinqor-cluster",
    description: "BlogHTML Sandbox Preview Worker (auto-registered)",
    healthUrl: "https://dinqor-bloghtml-preview.dinqor-web.workers.dev/healthz",
    intervalSeconds: 1800,
    failureThreshold: 3,
  },
  {
    name: "dinqor-sms",
    environment: "production",
    owner: "dinqor-cluster",
    description: "HeroSMS Activation Worker (auto-registered)",
    healthUrl: "https://dinqor-sms.dsirng101.workers.dev/healthz",
    intervalSeconds: 1800,
    failureThreshold: 3,
  },
  {
    name: "dinqor-storage",
    environment: "production",
    owner: "dinqor-cluster",
    description: "OSS Storage Center Container via Agent Authenticated Probe (auto-registered)",
    intervalSeconds: 1800,
    failureThreshold: 3,
  },
  {
    name: "dinqor-ppt-renderer",
    environment: "production",
    owner: "dinqor-cluster",
    description: "PPT Container Renderer via Agent Authenticated Probe (auto-registered)",
    intervalSeconds: 1800,
    failureThreshold: 3,
  },
  {
    name: "dinqor-document-converter",
    environment: "production",
    owner: "dinqor-cluster",
    description: "Document Converter Container via Agent Authenticated Probe (auto-registered)",
    intervalSeconds: 1800,
    failureThreshold: 3,
  },
  {
    name: "dinqor-code-sandbox",
    environment: "production",
    owner: "dinqor-cluster",
    description: "Python Code Sandbox Container via Agent Authenticated Probe (auto-registered)",
    intervalSeconds: 1800,
    failureThreshold: 3,
  },
] as const;

function registryEntries(env: GatewayClusterEnv) {
  const pin = pinnedAgent(env);
  return CANONICAL_REGISTRY_SERVICES.map(entry => {
    if ("healthUrl" in entry) return entry;
    const path = agentProbePaths.get(entry.name);
    if (!path) throw new Error("Missing managed Agent probe path");
    return { ...entry, healthUrl: (pin?.origin ?? sourceAgentOrigin) + path,
      ...(pin?.previous ? { previousHealthUrl: pin.previous + path } : {}) };
  });
}

async function bootstrapDownstreamService(
  serviceName: DownstreamServiceName,
  operatorId: number,
  env: GatewayClusterEnv,
): Promise<{ status: string; revision?: number; appliedKeys?: string[] }> {
  const dest = await resolveDownstreamTarget(serviceName, env);
  if ((!dest.baseUrl && !dest.binding) || !dest.token) {
    return { status: "unconfigured" };
  }
  try {
    const endpoint = new URL(
      "/internal/admin/bootstrap-runtime-settings",
      dest.baseUrl ?? `https://${serviceName}.internal`,
    );
    const response = await fetchWithServiceBinding(dest.binding, endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dinqor-service-token": dest.token,
      },
      body: JSON.stringify({
        operator: operatorId,
        defaults: CANONICAL_SERVICE_DEFAULTS[serviceName],
        ...(serviceName === "core"
          ? { mergeCsv: { SERVICE_REGISTRY_ALLOWED_HOSTS: [...CANONICAL_REGISTRY_ALLOWED_HOSTS,
              new URL(pinnedAgent(env)?.origin ?? sourceAgentOrigin).hostname] } }
          : {}),
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(7_000),
    });
    const payload: unknown = await response.json().catch(() => null);
    const data =
      isRecord(payload) && isRecord(payload.data) ? payload.data : null;
    if (!response.ok || !data) {
      return { status: `http_${response.status}` };
    }
    return {
      status: "ok",
      revision: Number(data.revision ?? 0),
      appliedKeys: Array.isArray(data.appliedKeys)
        ? data.appliedKeys.filter((k): k is string => typeof k === "string")
        : [],
    };
  } catch {
    return { status: "network_error" };
  }
}

/** Bootstraps managed cluster and service configurations from canonical baselines and Worker secrets without overwriting existing admin edits. */
export async function handleClusterBootstrapRequest(
  operatorId: number,
  env: GatewayClusterEnv,
): Promise<Response> {
  if (hasWriterPin(env) && (!pinnedAgent(env) || !(await resolveDownstreamTarget("agent", env)).token)) {
    return apiError(503, "Agent 写入端配置不完整");
  }
  const extraOrigins = env.CORS_ALLOWED_ORIGINS
    ? env.CORS_ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  const gatewayRes = await fetchCoreInternalJson(
    "/internal/admin/cluster-settings/gateway/bootstrap",
    env,
    {
      method: "POST",
      body: JSON.stringify({
        operator: operatorId,
        defaults: {
          GATEWAY_RATE_LIMIT_ENABLED:
            env.GATEWAY_RATE_LIMIT_ENABLED || (env.GATEWAY_RATE_LIMITER ? "true" : "false"),
          GATEWAY_SOFT_RATE_LIMIT_PER_MINUTE: "300",
        },
        mergeCsv: {
          CORS_ALLOWED_ORIGINS: [...CANONICAL_GATEWAY_ORIGINS, ...extraOrigins],
        },
      }),
    },
  );
  if (!gatewayRes.ok || !gatewayRes.data) {
    return apiError(503, "集群配置中心暂不可用");
  }

  const sharedRes = await fetchCoreInternalJson(
    "/internal/admin/cluster-settings/shared/bootstrap",
    env,
    {
      method: "POST",
      body: JSON.stringify({
        operator: operatorId,
        defaults: CANONICAL_SHARED_DEFAULTS,
      }),
    },
  );
  if (!sharedRes.ok || !sharedRes.data) {
    return apiError(503, "集群配置中心暂不可用");
  }

  const sharedRevision = Number(sharedRes.data.revision ?? 0);
  const sharedValues = isRecord(sharedRes.data.values) ? sharedRes.data.values : {};
  const syncResults = await fanoutSharedSettings(sharedRevision, sharedValues, env);

  const serviceEntries = await Promise.all(
    DOWNSTREAM_SERVICES.map(
      async (svc) => [svc, await bootstrapDownstreamService(svc, operatorId, env)] as const,
    ),
  );

  const registryRes = await fetchCoreInternalJson(
    "/internal/admin/services/auto-register",
    env,
    {
      method: "POST",
      body: JSON.stringify({
        operator: operatorId,
        entries: registryEntries(env),
      }),
    },
  );

  await refreshGatewayDynamicConfig(env);
  if (pinnedAgent(env)?.previous) {
    const registry = registryRes.data;
    const verified = registry?.verified;
    if (!registryRes.ok || !Array.isArray(registry?.review) || registry.review.length !== 0 ||
        !Array.isArray(verified) || verified.length !== agentProbePaths.size ||
        ![...agentProbePaths.keys()].every(name => verified.includes(name))) {
      return apiError(503, "Agent 监控地址未全部确认，请核对服务注册表");
    }
  }

  return adminSuccess({
    gateway: {
      revision: Number(gatewayRes.data.revision ?? 0),
      appliedKeys: Array.isArray(gatewayRes.data.appliedKeys) ? gatewayRes.data.appliedKeys : [],
    },
    shared: {
      revision: sharedRevision,
      appliedKeys: Array.isArray(sharedRes.data.appliedKeys) ? sharedRes.data.appliedKeys : [],
    },
    syncResults,
    services: Object.fromEntries(serviceEntries),
    registry: registryRes.ok && registryRes.data ? registryRes.data : null,
  });
}

export function updateCachedGatewayConfigFromView(
  env: GatewayClusterEnv,
  savedView: Record<string, unknown>,
): void {
  if (env.GATEWAY_CONFIG_MODE === "local" || !Array.isArray(savedView.fields)) return;
  const ns = cacheNamespace(env);
  const previous = dynamicConfigCache.get(ns)?.config;
  const values: Record<string, unknown> = {};
  for (const field of savedView.fields) {
    if (
      isRecord(field) &&
      typeof field.key === "string" &&
      typeof field.value === "string" &&
      field.source === "admin"
    ) {
      values[field.key] = field.value;
    }
  }
  const next = parseDynamicConfigFromValues(
    Number(savedView.revision ?? previous?.revision ?? 0),
    values,
  );
  dynamicConfigCache.set(ns, {
    expiresAt: Date.now() + CONFIG_CACHE_TTL_MS,
    refreshing: false,
    config: next,
  });
}

const REVEAL_OWNERS = new Set([
  "shared",
  "gateway",
  "core",
  "agent",
  "payment",
  "content-automation",
  "platform-integration",
  "bloghtml-preview",
  "sms",
]);

export async function handleRuntimeSettingReveal(
  owner: string,
  userId: number,
  request: Request,
  env: GatewayClusterEnv,
): Promise<Response> {
  if (!REVEAL_OWNERS.has(owner)) {
    return apiError(400, "Invalid runtime settings owner");
  }
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const key = typeof body?.key === "string" ? body.key.trim() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  if (!key) return apiError(400, "请选择要查看的密钥字段");
  if (!password) return apiError(400, "请输入登录密码");
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return apiError(401, "未登录或登录已过期");
  }

  const verifyRes = await fetchCoreInternalJson(
    "/internal/auth/verify-password",
    env,
    { method: "POST", body: JSON.stringify({ userId, password }) },
  );
  if (!verifyRes.ok || !verifyRes.data) {
    return apiError(503, "身份服务暂不可用");
  }
  if (!verifyRes.data.valid) {
    return apiError(403, "管理员密码验证失败");
  }

  const isCluster = owner === "shared" || owner === "gateway";
  const targetService: DownstreamServiceName = isCluster ? "core" : (owner as DownstreamServiceName);
  const targetPath = isCluster
    ? `/internal/admin/reveal-cluster-setting/${owner}`
    : "/internal/admin/reveal-runtime-setting";
  const dest = await resolveDownstreamTarget(targetService, env);
  if ((!dest.baseUrl && !dest.binding) || !dest.token) {
    return apiError(503, "集群配置中心暂不可用");
  }
  try {
    const endpoint = new URL(targetPath, dest.baseUrl ?? `https://${targetService}.internal`);
    const response = await fetchWithServiceBinding(dest.binding, endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dinqor-service-token": dest.token,
      },
      body: JSON.stringify({ key }),
    });
    const text = await response.text();
    return new Response(text, {
      status: response.status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  } catch {
    return apiError(503, "集群配置中心暂不可用");
  }
}
