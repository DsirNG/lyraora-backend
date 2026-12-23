import type {
  SystemLogInput,
  SystemLogLevel,
  SystemLogListResult,
  SystemLogRepository,
} from "../interfaces/system-log-repository.js";

const RETENTION_MS = 7 * 24 * 3600 * 1000;
const ALLOWED_SERVICES = new Set([
  "gateway",
  "core",
  "agent",
  "payment",
  "platform-integration",
  "content-automation",
  "bloghtml-preview",
  "sms",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanString(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

export class SystemLogService {
  constructor(private readonly repository: SystemLogRepository) {}

  async ingestRaw(rawLogs: unknown): Promise<number> {
    if (!Array.isArray(rawLogs) || rawLogs.length === 0) return 0;
    const entries: SystemLogInput[] = [];
    for (const item of rawLogs.slice(0, 60)) {
      if (!isRecord(item)) continue;
      const occurredAt = cleanString(item.occurredAt, 40);
      const service = cleanString(item.service, 40);
      const method = cleanString(item.method, 16).toUpperCase();
      const path = cleanString(item.path, 300);
      const routePattern = cleanString(item.routePattern, 200) || path;
      const status = Number(item.status);
      const latencyMs = Number(item.latencyMs);
      const traceId = cleanString(item.traceId, 128);
      if (!occurredAt || !service || !method || !path || !Number.isFinite(status)) {
        continue;
      }
      const rawLevel = cleanString(item.level, 10).toUpperCase();
      const level: SystemLogLevel =
        rawLevel === "ERROR" || status >= 500
          ? "ERROR"
          : rawLevel === "WARN" || status >= 400 || latencyMs >= 1500
            ? "WARN"
            : "INFO";
      const rawUserId = item.userId != null ? Number(item.userId) : null;
      const userId =
        rawUserId !== null && Number.isSafeInteger(rawUserId) && rawUserId > 0
          ? rawUserId
          : null;
      entries.push({
        occurredAt,
        level,
        service,
        method,
        path,
        routePattern,
        status: Math.max(0, Math.min(999, Math.trunc(status))),
        latencyMs: Number.isFinite(latencyMs) ? Math.max(0, Math.round(latencyMs * 10) / 10) : 0,
        traceId: traceId || "-",
        requestId: cleanString(item.requestId, 128),
        userId,
        clientIp: cleanString(item.clientIp, 64),
        userAgent: cleanString(item.userAgent, 180),
        message: cleanString(item.message, 400),
      });
    }
    if (entries.length === 0) return 0;
    const retentionCutoffIso = new Date(Date.now() - RETENTION_MS).toISOString();
    await this.repository.ingest(entries, retentionCutoffIso);
    return entries.length;
  }

  async list(input: {
    page: number;
    size: number;
    hours: number;
    service?: string;
    level?: string;
    statusGroup?: string;
    keyword?: string;
  }): Promise<SystemLogListResult> {
    const safeHours = [1, 6, 24, 168].includes(input.hours) ? input.hours : 24;
    const sinceIso = new Date(Date.now() - safeHours * 3600 * 1000).toISOString();
    const service =
      input.service && ALLOWED_SERVICES.has(input.service) ? input.service : undefined;
    const upperLevel = input.level?.toUpperCase();
    const level: SystemLogLevel | undefined =
      upperLevel === "ERROR" || upperLevel === "WARN" || upperLevel === "INFO"
        ? upperLevel
        : undefined;
    const statusGroup =
      input.statusGroup === "5xx" || input.statusGroup === "4xx" || input.statusGroup === "slow"
        ? input.statusGroup
        : undefined;
    const keyword = input.keyword?.trim().slice(0, 80) || undefined;
    return this.repository.list({
      page: Math.max(1, input.page),
      size: Math.min(100, Math.max(1, input.size)),
      sinceIso,
      service,
      level,
      statusGroup,
      keyword,
    });
  }

  async clear(olderThanHours?: number): Promise<{ deleted: number }> {
    const olderThanIso =
      typeof olderThanHours === "number" && Number.isFinite(olderThanHours) && olderThanHours > 0
        ? new Date(Date.now() - olderThanHours * 3600 * 1000).toISOString()
        : undefined;
    const deleted = await this.repository.clear(olderThanIso);
    return { deleted };
  }
}
