import type {
  ClusterTrafficRepository,
  TrafficBucketInput,
  TrafficErrorSampleInput,
} from "../interfaces/cluster-traffic-repository.js";

const RETENTION_DAYS = 14;

function cleanText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function nonNegativeInt(value: unknown, max = 10_000_000): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
    return null;
  }
  return value;
}

function nonNegativeNumber(value: unknown, max = 1_000_000_000): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) {
    return null;
  }
  return value;
}

export class ClusterTrafficService {
  constructor(private readonly repository: ClusterTrafficRepository) {}

  async ingest(rawBuckets: unknown, rawErrors: unknown, now = new Date()): Promise<{
    acceptedBuckets: number;
    acceptedErrors: number;
  } | null> {
    if (!Array.isArray(rawBuckets) || !Array.isArray(rawErrors)) return null;
    if (rawBuckets.length > 200 || rawErrors.length > 50) return null;

    const buckets: TrafficBucketInput[] = [];
    for (const item of rawBuckets) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const row = item as Record<string, unknown>;
      const minuteUtc = cleanText(row.minuteUtc, 30);
      const service = cleanText(row.service, 64);
      const requests = nonNegativeInt(row.requests);
      const status2xx = nonNegativeInt(row.status2xx);
      const status4xx = nonNegativeInt(row.status4xx);
      const status5xx = nonNegativeInt(row.status5xx);
      const totalLatencyMs = nonNegativeNumber(row.totalLatencyMs);
      const maxLatencyMs = nonNegativeNumber(row.maxLatencyMs);
      if (
        !minuteUtc ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00Z$/.test(minuteUtc) ||
        !service ||
        !/^[a-z0-9-]+$/.test(service) ||
        requests === null ||
        status2xx === null ||
        status4xx === null ||
        status5xx === null ||
        totalLatencyMs === null ||
        maxLatencyMs === null
      ) {
        return null;
      }
      if (requests > 0) {
        buckets.push({
          minuteUtc,
          service,
          requests,
          status2xx,
          status4xx,
          status5xx,
          totalLatencyMs,
          maxLatencyMs,
        });
      }
    }

    const errors: TrafficErrorSampleInput[] = [];
    for (const item of rawErrors) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const row = item as Record<string, unknown>;
      const occurredAt = cleanText(row.occurredAt, 40);
      const traceId = cleanText(row.traceId, 128);
      const service = cleanText(row.service, 64);
      const method = cleanText(row.method, 16);
      const routePattern = cleanText(row.routePattern, 200);
      const status = nonNegativeInt(row.status, 599);
      const latencyMs = nonNegativeNumber(row.latencyMs, 600_000);
      const reason = cleanText(row.reason, 120);
      if (
        !occurredAt ||
        !traceId ||
        !service ||
        !method ||
        !routePattern ||
        status === null ||
        status < 400 ||
        latencyMs === null ||
        !reason
      ) {
        return null;
      }
      errors.push({
        occurredAt,
        traceId,
        service,
        method: method.toUpperCase(),
        routePattern,
        status,
        latencyMs,
        reason,
      });
    }

    if (buckets.length === 0 && errors.length === 0) {
      return { acceptedBuckets: 0, acceptedErrors: 0 };
    }

    const cutoffIso = new Date(now.getTime() - RETENTION_DAYS * 86_400_000)
      .toISOString()
      .slice(0, 16) + ":00Z";
    await this.repository.ingest(buckets, errors, cutoffIso);
    return { acceptedBuckets: buckets.length, acceptedErrors: errors.length };
  }

  async report(hours: number, now = new Date()) {
    const since = new Date(now.getTime() - hours * 3_600_000);
    const sinceIso = `${since.toISOString().slice(0, 16)}:00Z`;
    const data = await this.repository.report(sinceIso, hours > 6, 50);

    let totalRequests = 0;
    let total2xx = 0;
    let total4xx = 0;
    let total5xx = 0;
    let weightedLatency = 0;
    let maxLatencyMs = 0;

    for (const item of data.byService) {
      totalRequests += item.requests;
      total2xx += item.status2xx;
      total4xx += item.status4xx;
      total5xx += item.status5xx;
      weightedLatency += item.avgLatencyMs * item.requests;
      if (item.maxLatencyMs > maxLatencyMs) maxLatencyMs = item.maxLatencyMs;
    }

    return {
      hours,
      sinceUtc: sinceIso,
      generatedAt: now.toISOString(),
      summary: {
        totalRequests,
        status2xx: total2xx,
        status4xx: total4xx,
        status5xx: total5xx,
        errorRatePercent:
          totalRequests > 0
            ? Math.round((total5xx / totalRequests) * 10000) / 100
            : 0,
        avgLatencyMs:
          totalRequests > 0
            ? Math.round((weightedLatency / totalRequests) * 10) / 10
            : 0,
        maxLatencyMs,
      },
      byService: data.byService,
      timeline: data.timeline,
      recentErrors: data.recentErrors,
    };
  }
}
