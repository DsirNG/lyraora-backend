import { recordD1Usage, type D1Binding } from "@dinqor/worker-runtime";
import type {
  SystemLogInput,
  SystemLogLevel,
  SystemLogListResult,
  SystemLogQuery,
  SystemLogRecord,
  SystemLogRepository,
} from "../interfaces/system-log-repository.js";

const MAX_RETAINED_LOGS = 3000;
const SLOW_LATENCY_MS = 1500;

let schemaReadyPromise: Promise<void> | null = null;

export class D1SystemLogMapper implements SystemLogRepository {
  constructor(private readonly db: D1Binding) {}

  private async ensureSchema(): Promise<void> {
    if (!schemaReadyPromise) {
      schemaReadyPromise = this.db
        .batch([
          this.db.prepare(
            `CREATE TABLE IF NOT EXISTS admin_system_logs (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               occurred_at TEXT NOT NULL,
               level TEXT NOT NULL,
               service TEXT NOT NULL,
               method TEXT NOT NULL,
               path TEXT NOT NULL,
               route_pattern TEXT NOT NULL,
               status INTEGER NOT NULL,
               latency_ms REAL NOT NULL DEFAULT 0,
               trace_id TEXT NOT NULL,
               request_id TEXT NOT NULL DEFAULT '',
               user_id INTEGER,
               client_ip TEXT NOT NULL DEFAULT '',
               user_agent TEXT NOT NULL DEFAULT '',
               message TEXT NOT NULL DEFAULT '',
               created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
             )`,
          ),
          this.db.prepare(
            `CREATE INDEX IF NOT EXISTS idx_admin_system_logs_occurred
             ON admin_system_logs (occurred_at DESC, id DESC)`,
          ),
          this.db.prepare(
            `CREATE INDEX IF NOT EXISTS idx_admin_system_logs_service_status
             ON admin_system_logs (service, status, occurred_at DESC)`,
          ),
          this.db.prepare(
            `CREATE INDEX IF NOT EXISTS idx_admin_system_logs_level_occurred
             ON admin_system_logs (level, occurred_at DESC)`,
          ),
        ])
        .then(() => undefined)
        .catch((err) => {
          schemaReadyPromise = null;
          throw err;
        });
    }
    await schemaReadyPromise;
  }

  async ingest(logs: SystemLogInput[], retentionCutoffIso: string): Promise<void> {
    if (logs.length === 0) return;
    await this.ensureSchema();
    const statements = logs.map((entry) =>
      this.db
        .prepare(
          `INSERT INTO admin_system_logs(
             occurred_at, level, service, method, path, route_pattern,
             status, latency_ms, trace_id, request_id, user_id,
             client_ip, user_agent, message
           ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          entry.occurredAt,
          entry.level,
          entry.service,
          entry.method,
          entry.path,
          entry.routePattern,
          entry.status,
          entry.latencyMs,
          entry.traceId,
          entry.requestId ?? "",
          entry.userId ?? null,
          entry.clientIp ?? "",
          entry.userAgent ?? "",
          entry.message ?? "",
        ),
    );

    statements.push(
      this.db
        .prepare("DELETE FROM admin_system_logs WHERE occurred_at < ?")
        .bind(retentionCutoffIso),
    );
    statements.push(
      this.db.prepare(
        // Two PK seeks suffice until overflow is possible. IDs can have holes after
        // expiry or manual pruning, so only a real N+1th row can supply the cutoff.
        `DELETE FROM admin_system_logs
         WHERE id <= (SELECT CASE WHEN
           (SELECT MAX(id) FROM admin_system_logs) - (SELECT MIN(id) FROM admin_system_logs) >= ${MAX_RETAINED_LOGS}
           THEN (SELECT id FROM admin_system_logs ORDER BY id DESC LIMIT 1 OFFSET ${MAX_RETAINED_LOGS})
         END)`,
      ),
    );

    recordD1Usage('core.logs', ...await this.db.batch(statements));
  }

  async list(query: SystemLogQuery): Promise<SystemLogListResult> {
    await this.ensureSchema();
    const where: string[] = ["occurred_at >= ?"];
    const params: Array<string | number | null> = [query.sinceIso];

    if (query.service) {
      where.push("service = ?");
      params.push(query.service);
    }
    if (query.level) {
      where.push("level = ?");
      params.push(query.level);
    }
    if (query.statusGroup === "5xx") {
      where.push("status >= 500");
    } else if (query.statusGroup === "4xx") {
      where.push("status >= 400 AND status < 500");
    } else if (query.statusGroup === "slow") {
      where.push("latency_ms >= ?");
      params.push(SLOW_LATENCY_MS);
    }
    if (query.keyword) {
      const like = `%${query.keyword}%`;
      where.push("(path LIKE ? OR route_pattern LIKE ? OR message LIKE ? OR trace_id LIKE ? OR request_id LIKE ?)");
      params.push(like, like, like, like, like);
    }

    const whereClause = `WHERE ${where.join(" AND ")}`;
    const offset = (query.page - 1) * query.size;

    // Count filtered matches during the existing summary scan, not in a third query.
    const matches = where.slice(1).join(" AND ") || "1";
    const [summaryRow, rows] = await Promise.all([
      this.db
        .prepare(
          `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE ${matches}) AS matches,
                  SUM(CASE WHEN status >= 500 OR level = 'ERROR' THEN 1 ELSE 0 END) AS errorCount,
                  SUM(CASE WHEN status >= 400 AND status < 500 THEN 1 ELSE 0 END) AS warnCount,
                  SUM(CASE WHEN latency_ms >= ? THEN 1 ELSE 0 END) AS slowCount
           FROM admin_system_logs
           WHERE occurred_at >= ?`,
        )
        .bind(...params.slice(1), SLOW_LATENCY_MS, query.sinceIso)
        .first<Record<string, unknown>>(),
      this.db
        .prepare(
          `SELECT id,
                  occurred_at AS occurredAt,
                  level,
                  service,
                  method,
                  path,
                  route_pattern AS routePattern,
                  status,
                  latency_ms AS latencyMs,
                  trace_id AS traceId,
                  request_id AS requestId,
                  user_id AS userId,
                  client_ip AS clientIp,
                  user_agent AS userAgent,
                  message
           FROM admin_system_logs
           ${whereClause}
           ORDER BY occurred_at DESC, id DESC
           LIMIT ? OFFSET ?`,
        )
        .bind(...params, query.size, offset)
        .all<Record<string, unknown>>(),
    ]);

    const records: SystemLogRecord[] = (rows.results ?? []).map((row) => ({
      id: Number(row.id ?? 0),
      occurredAt: String(row.occurredAt ?? ""),
      level: (row.level === "ERROR" || row.level === "WARN" ? row.level : "INFO") as SystemLogLevel,
      service: String(row.service ?? ""),
      method: String(row.method ?? ""),
      path: String(row.path ?? ""),
      routePattern: String(row.routePattern ?? ""),
      status: Number(row.status ?? 0),
      latencyMs: Math.round(Number(row.latencyMs ?? 0) * 10) / 10,
      traceId: String(row.traceId ?? ""),
      requestId: String(row.requestId ?? ""),
      userId: row.userId != null && Number.isFinite(Number(row.userId)) ? Number(row.userId) : null,
      clientIp: String(row.clientIp ?? ""),
      userAgent: String(row.userAgent ?? ""),
      message: String(row.message ?? ""),
    }));

    return {
      records,
      total: Number(summaryRow?.matches ?? 0),
      page: query.page,
      size: query.size,
      summary: {
        total: Number(summaryRow?.total ?? 0),
        errorCount: Number(summaryRow?.errorCount ?? 0),
        warnCount: Number(summaryRow?.warnCount ?? 0),
        slowCount: Number(summaryRow?.slowCount ?? 0),
      },
    };
  }

  async clear(olderThanIso?: string): Promise<number> {
    await this.ensureSchema();
    const result = olderThanIso
      ? await this.db
          .prepare("DELETE FROM admin_system_logs WHERE occurred_at < ?")
          .bind(olderThanIso)
          .run()
      : await this.db.prepare("DELETE FROM admin_system_logs").run();
    return Number(result.meta?.changes ?? 0);
  }
}
