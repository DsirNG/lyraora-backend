import type { D1Binding } from "@dinqor/worker-runtime";
import type { ProbeResult, RegisteredService, RegistryInput, ServiceRegistryRepository } from "../interfaces/service-registry.js";

const columns = `id, name, environment, owner, description, health_url AS healthUrl,
 interval_seconds AS intervalSeconds, failure_threshold AS failureThreshold, lifecycle,
 revision, failures, last_checked_at AS lastCheckedAt, last_success_at AS lastSuccessAt,
 latency_ms AS latencyMs, http_status AS httpStatus, reason, next_check_at AS nextCheckAt,
 lease_token AS leaseToken, updated_at AS updatedAt`;

export class D1ServiceRegistryMapper implements ServiceRegistryRepository {
  constructor(private readonly db: D1Binding) {}
  async list() {
    return (await this.db.prepare(`SELECT ${columns} FROM admin_registered_services WHERE lifecycle <> 'removed' ORDER BY environment, name`).all<RegisteredService>()).results;
  }
  find(id: string) {
    return this.db.prepare(`SELECT ${columns} FROM admin_registered_services WHERE id=?`).bind(id).first<RegisteredService>();
  }
  async save(id: string, input: RegistryInput, revision: number | null, actor: number, now: string) {
    const values = [input.name, input.environment, input.owner, input.description, input.healthUrl, input.intervalSeconds, input.failureThreshold, input.lifecycle];
    try {
      const statement = revision === null
        ? this.db.prepare(`INSERT INTO admin_registered_services
          (id,name,environment,owner,description,health_url,interval_seconds,failure_threshold,lifecycle,revision,next_check_at,updated_at,updated_by)
          SELECT ?,?,?,?,?,?,?,?,?,1,?,?,? WHERE (SELECT COUNT(*) FROM admin_registered_services WHERE lifecycle <> 'removed') < 50
          ON CONFLICT DO NOTHING`).bind(id, ...values, now, now, actor)
        : this.db.prepare(`UPDATE admin_registered_services SET name=?,environment=?,owner=?,description=?,health_url=?,interval_seconds=?,failure_threshold=?,lifecycle=?,
          revision=revision+1, failures=0,last_checked_at=NULL,last_success_at=NULL,latency_ms=NULL,http_status=NULL,reason=NULL,
          lease_until=NULL,lease_token=NULL,next_check_at=?,updated_at=?,updated_by=? WHERE id=? AND revision=? AND lifecycle <> 'removed'`)
          .bind(...values, now, now, actor, id, revision);
      return (await statement.run()).meta.changes === 1;
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) return false;
      throw error;
    }
  }
  async history(id: string) {
    return (await this.db.prepare(`SELECT checked_at AS checkedAt, success, latency_ms AS latencyMs, http_status AS httpStatus, reason
      FROM admin_service_probe_history WHERE service_id=? ORDER BY id DESC LIMIT 100`).bind(id).all<ProbeResult>()).results.map(row => ({ ...row, success: Boolean(row.success) }));
  }
  async claim(now: string, leaseUntil: string, token: string) {
    // A single conditional UPDATE claims a bounded batch across overlapping cron invocations.
    return (await this.db.prepare(`UPDATE admin_registered_services SET lease_until=?,lease_token=?
      WHERE id IN (SELECT id FROM admin_registered_services WHERE lifecycle='active' AND next_check_at<=?
        AND (lease_until IS NULL OR lease_until<=?) ORDER BY next_check_at LIMIT 50)
      AND lifecycle='active' AND (lease_until IS NULL OR lease_until<=?) RETURNING ${columns}`)
      .bind(leaseUntil, token, now, now, now).all<RegisteredService>()).results;
  }
  async complete(service: RegisteredService, result: ProbeResult, next: string) {
    // Routine unchanged healthy checks only advance service status timestamps without bloating D1 probe history.
    const guard = `id=? AND revision=? AND lease_token=? AND lifecycle='active'`;
    const shouldRecordHistory =
      !service.lastCheckedAt ||
      !result.success ||
      service.failures > 0 ||
      service.httpStatus !== result.httpStatus ||
      service.reason !== result.reason;
    const updateServiceStmt = this.db
      .prepare(`UPDATE admin_registered_services SET failures=?,last_checked_at=?,last_success_at=CASE WHEN ?=1 THEN ? ELSE last_success_at END,
        latency_ms=?,http_status=?,reason=?,next_check_at=?,lease_until=NULL,lease_token=NULL WHERE ${guard}`)
      .bind(
        result.success ? 0 : service.failures + 1,
        result.checkedAt,
        Number(result.success),
        result.checkedAt,
        result.latencyMs,
        result.httpStatus,
        result.reason,
        next,
        service.id,
        service.revision,
        service.leaseToken,
      );
    if (!shouldRecordHistory) {
      await updateServiceStmt.run();
      return;
    }
    await this.db.batch([
      this.db.prepare(`INSERT INTO admin_service_probe_history(service_id,checked_at,success,latency_ms,http_status,reason)
        SELECT id,?,?,?,?,? FROM admin_registered_services WHERE ${guard}`)
        .bind(result.checkedAt, Number(result.success), result.latencyMs, result.httpStatus, result.reason, service.id, service.revision, service.leaseToken),
      updateServiceStmt,
      this.db.prepare(`DELETE FROM admin_service_probe_history WHERE service_id=? AND id <=
        (SELECT id FROM admin_service_probe_history WHERE service_id=? ORDER BY id DESC LIMIT 1 OFFSET 100)`).bind(service.id, service.id),
    ]);
  }
  async cleanup(cutoff: string) {
    await this.db.batch([
      this.db.prepare("DELETE FROM admin_service_probe_history WHERE checked_at < ?").bind(cutoff),
      this.db.prepare("DELETE FROM admin_registered_services WHERE lifecycle='removed' AND updated_at < ? AND NOT EXISTS (SELECT 1 FROM admin_service_probe_history WHERE service_id=admin_registered_services.id)").bind(cutoff),
    ]);
  }
}
