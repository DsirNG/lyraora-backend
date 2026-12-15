import type { D1Binding, AdminReportQuery } from "@dinqor/worker-runtime";
import type { AdminReportRepository } from "../interfaces/admin-report-repository.js";
/** Returns operational metadata only; private messages, task bodies and provider payloads are never selected. */
export class D1AdminReportMapper implements AdminReportRepository {
  constructor(private readonly db: D1Binding) {}
  async report(q: AdminReportQuery): Promise<Record<string, unknown>> {
    const filter = q.userId === null ? "" : " AND user_id=?";
    const args = [q.start, q.end, ...(q.userId === null ? [] : [q.userId])];
    const jobs = `SELECT id,user_id AS userId,'publication' AS kind,status,created_at AS createdAt,updated_at AS updatedAt FROM blog_publish_record WHERE created_at>=? AND created_at<?${filter}
      UNION ALL SELECT id,user_id AS userId,'email' AS kind,status,created_at AS createdAt,updated_at AS updatedAt FROM email_reminder_task WHERE deleted_at IS NULL AND created_at>=? AND created_at<?${filter}
      UNION ALL SELECT id,user_id AS userId,'blog-agent' AS kind,status,created_at AS createdAt,updated_at AS updatedAt FROM blog_agent_task WHERE created_at>=? AND created_at<?${filter}`;
    const results = await this.db.batch([
      this.db
        .prepare(
          `SELECT COUNT(*) AS tasks,SUM(UPPER(status)='FAILED') AS failed,SUM(UPPER(status) IN ('PENDING','RUNNING','SENDING','CREATED','GENERATING')) AS pending,SUM(UPPER(status) IN ('SENT','SUCCEEDED','COMPLETED')) AS succeeded FROM (${jobs})`,
        )
        .bind(...args, ...args, ...args),
      this.db
        .prepare(
          `SELECT * FROM (${jobs}) ORDER BY createdAt DESC,id DESC LIMIT ? OFFSET ?`,
        )
        .bind(...args, ...args, ...args, q.size, q.offset),
      this.db
        .prepare(
          `SELECT kind,status,COUNT(*) AS calls FROM (${jobs}) GROUP BY kind,status ORDER BY kind,status`,
        )
        .bind(...args, ...args, ...args),
    ]);
    return {
      summary: Object.fromEntries(
        Object.entries(results[0].results?.[0] ?? {}).map(([key, value]) => [
          key,
          Number(value ?? 0),
        ]),
      ),
      records: results[1].results ?? [],
      breakdown: results[2].results ?? [],
      total: Number(results[0].results?.[0]?.tasks ?? 0),
    };
  }
}
