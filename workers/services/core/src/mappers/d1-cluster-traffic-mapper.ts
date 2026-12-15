import { recordD1Usage, type D1Binding } from "@dinqor/worker-runtime";
import type {
  ClusterTrafficReportData,
  ClusterTrafficRepository,
  ServiceTrafficRow,
  TrafficBucketInput,
  TrafficErrorSampleInput,
  TrafficErrorSampleRecord,
  TrafficTimelinePoint,
} from "../interfaces/cluster-traffic-repository.js";

const TRAFFIC_RETENTION_PRUNE_INTERVAL_MS = 30 * 60_000;
let lastTrafficRetentionPruneMs = 0;

export class D1ClusterTrafficMapper implements ClusterTrafficRepository {
  constructor(private readonly db: D1Binding) {}

  async ingest(
    buckets: TrafficBucketInput[],
    errors: TrafficErrorSampleInput[],
    retentionCutoffIso: string,
  ): Promise<void> {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const statements = [];

    for (const b of buckets) {
      statements.push(
        this.db
          .prepare(
            `INSERT INTO admin_gateway_traffic_buckets(
               minute_utc, service, requests, status_2xx, status_4xx, status_5xx, total_latency_ms, max_latency_ms, updated_at
             ) VALUES(?,?,?,?,?,?,?,?,?)
             ON CONFLICT(minute_utc, service) DO UPDATE SET
               requests = admin_gateway_traffic_buckets.requests + excluded.requests,
               status_2xx = admin_gateway_traffic_buckets.status_2xx + excluded.status_2xx,
               status_4xx = admin_gateway_traffic_buckets.status_4xx + excluded.status_4xx,
               status_5xx = admin_gateway_traffic_buckets.status_5xx + excluded.status_5xx,
               total_latency_ms = admin_gateway_traffic_buckets.total_latency_ms + excluded.total_latency_ms,
               max_latency_ms = MAX(admin_gateway_traffic_buckets.max_latency_ms, excluded.max_latency_ms),
               updated_at = excluded.updated_at`,
          )
          .bind(
            b.minuteUtc,
            b.service,
            b.requests,
            b.status2xx,
            b.status4xx,
            b.status5xx,
            b.totalLatencyMs,
            b.maxLatencyMs,
            now,
          ),
      );
    }

    for (const err of errors) {
      statements.push(
        this.db
          .prepare(
            `INSERT INTO admin_gateway_error_samples(
               occurred_at, trace_id, service, method, route_pattern, status, latency_ms, reason
             ) VALUES(?,?,?,?,?,?,?,?)`,
          )
          .bind(
            err.occurredAt,
            err.traceId,
            err.service,
            err.method,
            err.routePattern,
            err.status,
            err.latencyMs,
            err.reason,
          ),
      );
    }

    if (nowMs - lastTrafficRetentionPruneMs >= TRAFFIC_RETENTION_PRUNE_INTERVAL_MS) {
      lastTrafficRetentionPruneMs = nowMs;
      statements.push(
        this.db
          .prepare("DELETE FROM admin_gateway_traffic_buckets WHERE minute_utc < ?")
          .bind(retentionCutoffIso),
      );
    }
    if (errors.length > 0) {
      statements.push(
        this.db.prepare(
          // Two PK seeks suffice until overflow is possible. IDs can have holes after
          // expiry or manual pruning, so only a real N+1th row can supply the cutoff.
          `DELETE FROM admin_gateway_error_samples
           WHERE id <= (SELECT CASE WHEN
             (SELECT MAX(id) FROM admin_gateway_error_samples) - (SELECT MIN(id) FROM admin_gateway_error_samples) >= 200
             THEN (SELECT id FROM admin_gateway_error_samples ORDER BY id DESC LIMIT 1 OFFSET 200)
           END)`,
        ),
      );
    }

    if (statements.length > 0) {
      recordD1Usage('core.traffic', ...await this.db.batch(statements));
    }
  }

  async report(
    sinceIso: string,
    groupByHour: boolean,
    errorLimit: number,
  ): Promise<ClusterTrafficReportData> {
    const bucketExpr = groupByHour
      ? "substr(minute_utc, 1, 13) || ':00:00Z'"
      : "minute_utc";

    const [serviceRows, timelineRows, errorRows] = await Promise.all([
      this.db
        .prepare(
          // Unary + keeps SQLite from scanning the service-first index to avoid a sort.
          // Seek the minute range first, then group only the requested window.
          `SELECT service,
                  SUM(requests) AS requests,
                  SUM(status_2xx) AS status2xx,
                  SUM(status_4xx) AS status4xx,
                  SUM(status_5xx) AS status5xx,
                  SUM(total_latency_ms) AS totalLatencyMs,
                  MAX(max_latency_ms) AS maxLatencyMs
           FROM admin_gateway_traffic_buckets
           WHERE minute_utc >= ?
           GROUP BY +service
           ORDER BY requests DESC, service ASC`,
        )
        .bind(sinceIso)
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT ${bucketExpr} AS bucketUtc,
                  SUM(requests) AS requests,
                  SUM(status_4xx) AS status4xx,
                  SUM(status_5xx) AS status5xx,
                  SUM(total_latency_ms) AS totalLatencyMs
           FROM admin_gateway_traffic_buckets
           WHERE minute_utc >= ?
           GROUP BY bucketUtc
           ORDER BY bucketUtc ASC`,
        )
        .bind(sinceIso)
        .all<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT id,
                  occurred_at AS occurredAt,
                  trace_id AS traceId,
                  service,
                  method,
                  route_pattern AS routePattern,
                  status,
                  latency_ms AS latencyMs,
                  reason
           FROM admin_gateway_error_samples
           WHERE occurred_at >= ?
           ORDER BY id DESC
           LIMIT ?`,
        )
        .bind(sinceIso, errorLimit)
        .all<Record<string, unknown>>(),
    ]);

    const byService: ServiceTrafficRow[] = (serviceRows.results ?? []).map((row) => {
      const requests = Number(row.requests ?? 0);
      const totalLatency = Number(row.totalLatencyMs ?? 0);
      return {
        service: String(row.service ?? ""),
        requests,
        status2xx: Number(row.status2xx ?? 0),
        status4xx: Number(row.status4xx ?? 0),
        status5xx: Number(row.status5xx ?? 0),
        avgLatencyMs: requests > 0 ? Math.round((totalLatency / requests) * 10) / 10 : 0,
        maxLatencyMs: Math.round(Number(row.maxLatencyMs ?? 0) * 10) / 10,
      };
    });

    const timeline: TrafficTimelinePoint[] = (timelineRows.results ?? []).map((row) => {
      const requests = Number(row.requests ?? 0);
      const totalLatency = Number(row.totalLatencyMs ?? 0);
      return {
        bucketUtc: String(row.bucketUtc ?? ""),
        requests,
        status4xx: Number(row.status4xx ?? 0),
        status5xx: Number(row.status5xx ?? 0),
        avgLatencyMs: requests > 0 ? Math.round((totalLatency / requests) * 10) / 10 : 0,
      };
    });

    const recentErrors: TrafficErrorSampleRecord[] = (errorRows.results ?? []).map((row) => ({
      id: Number(row.id ?? 0),
      occurredAt: String(row.occurredAt ?? ""),
      traceId: String(row.traceId ?? ""),
      service: String(row.service ?? ""),
      method: String(row.method ?? ""),
      routePattern: String(row.routePattern ?? ""),
      status: Number(row.status ?? 500),
      latencyMs: Math.round(Number(row.latencyMs ?? 0) * 10) / 10,
      reason: String(row.reason ?? ""),
    }));

    return { byService, timeline, recentErrors };
  }
}
