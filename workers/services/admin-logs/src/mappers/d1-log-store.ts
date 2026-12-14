import type { D1Binding } from "@dinqor/worker-runtime";
import type { Filter, LogStore, Sample } from "../interfaces/log-store.js";

export class D1LogStore implements LogStore {
  constructor(private db: D1Binding) {}

  async save(batch: string, entries: Sample[], minute: number) {
    // One atomic insert across all senders. At most eight samples per receiving minute;
    // the lookup never scans the full history. Duplicate batches cannot replace samples.
    const result = await this.db.prepare(`INSERT OR IGNORE INTO log_sample
      (delivery,received_minute,occurred_at,service,method,route,status,latency_ms,trace_id)
      SELECT ? || ':' || key, ?, value->>'occurredAt', value->>'service', value->>'method',
        value->>'route', value->>'status', value->>'latencyMs', value->>'traceId'
      FROM json_each(?) ORDER BY key
      LIMIT (SELECT 8 - COUNT(*) FROM (SELECT received_minute FROM log_sample ORDER BY id DESC LIMIT 8)
        WHERE received_minute >= ?)`)
      .bind(batch, minute, JSON.stringify(entries), minute).run();
    return result.meta.changes;
  }

  async read(query: Filter, day: number) {
    // Guard the shared management-account quota even for repeated deep filters.
    const allowed = await this.db.prepare(`INSERT INTO log_read_budget (id, day, used) VALUES (1, ?, 1)
      ON CONFLICT(id) DO UPDATE SET day = excluded.day,
        used = CASE WHEN day < excluded.day THEN 1 ELSE used + 1 END
      WHERE day < excluded.day OR (day = excluded.day AND used < 200) RETURNING used`).bind(day).first();
    if (!allowed) return null;
    const filters = ['occurred_at >= ?'];
    const args: string[] = [query.since];
    if (query.service) { filters.push('service = ?'); args.push(query.service); }
    if (query.level) filters.push(query.level === 'ERROR' ? 'status >= 500' : query.level === 'WARN' ? 'status < 500' : '0');
    if (query.statusGroup) filters.push(query.statusGroup === 'slow' ? 'latency_ms >= 1500' :
      query.statusGroup === '5xx' ? 'status >= 500' : 'status BETWEEN 400 AND 499');
    if (query.keyword) {
      filters.push(`instr(lower(route || ' ' || trace_id || ' HTTP ' || status),lower(?)) > 0`);
      args.push(query.keyword);
    }
    const where = filters.join(' AND ');
    const [stats, rows] = await this.db.batch([
      this.db.prepare(`SELECT COUNT(*) total, COUNT(*) FILTER (WHERE status >= 500) errorCount,
        COUNT(*) FILTER (WHERE status BETWEEN 400 AND 499) warnCount,
        COUNT(*) FILTER (WHERE latency_ms >= 1500) slowCount,
        COUNT(*) FILTER (WHERE ${where}) matches FROM log_sample WHERE occurred_at >= ?`)
        .bind(...args, query.since),
      this.db.prepare(`SELECT id, occurred_at occurredAt, service, method, route, status, latency_ms latencyMs,
        trace_id traceId FROM log_sample WHERE ${where} ORDER BY occurred_at DESC, id DESC LIMIT ? OFFSET ?`)
        .bind(...args, query.size, (query.page - 1) * query.size),
    ]);
    if (!stats.results?.[0] || !rows.results) throw new Error('Log query failed');
    const {matches, ...summary} = stats.results[0] as Record<string, number>;
    return {records: rows.results as (Sample & {id: number})[], summary, total: matches};
  }

  async clear(before?: string) {
    const sql = before ? this.db.prepare('DELETE FROM log_sample WHERE occurred_at < ?').bind(before)
      : this.db.prepare('DELETE FROM log_sample');
    return (await sql.run()).meta.changes;
  }
}
