import type { D1Binding } from "@dinqor/worker-runtime";
import type { DomainInput, DomainRepository, ManagedDomain } from "../interfaces/domain-repository.js";

const columns = `id,name,registrar,provider_id AS providerId,expires_on AS expiresOn,renewal_on AS renewalOn,recipient,
  renewal_url AS renewalUrl,notes,enabled,revision,status,attempts,next_attempt_at AS nextAttemptAt,sent_at AS sentAt,lease`;
export class D1DomainMapper implements DomainRepository {
  constructor(private readonly db: D1Binding) {}
  async list(): Promise<ManagedDomain[]> {
    const { results } = await this.db.prepare(`SELECT ${columns} FROM managed_domain ORDER BY renewal_on,name`).all<ManagedDomain>();
    return results.map(row => ({ ...row, enabled: Boolean(row.enabled) }));
  }
  async save(id: string, revision: number, input: DomainInput, now: string): Promise<boolean> {
    const values = [input.name,input.registrar,input.providerId,input.expiresOn,input.renewalOn,input.recipient,input.renewalUrl,input.notes,Number(input.enabled),input.renewalOn + "T01:00:00.000Z",now];
    // A record being delivered cannot be edited: its claimed payload must remain stable.
    const statement = revision === 0
      ? this.db.prepare(`INSERT INTO managed_domain(name,registrar,provider_id,expires_on,renewal_on,recipient,renewal_url,notes,enabled,next_attempt_at,updated_at,id)
          SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM managed_domain)<1000 ON CONFLICT(name) DO NOTHING`).bind(...values,id)
      : this.db.prepare(`UPDATE managed_domain SET name=?,registrar=?,provider_id=?,expires_on=?,renewal_on=?,recipient=?,renewal_url=?,notes=?,enabled=?,
          next_attempt_at=?,updated_at=?,revision=revision+1,status='PENDING',attempts=0,sent_at=NULL,lease=NULL,lease_until=NULL
          WHERE id=? AND revision=? AND status<>'SENDING' AND NOT EXISTS (SELECT 1 FROM managed_domain WHERE name=? AND id<>?)`)
        .bind(...values,id,revision,input.name,id);
    return (await statement.run()).meta.changes === 1;
  }
  async remove(id: string, revision: number): Promise<boolean> {
    return (await this.db.prepare("DELETE FROM managed_domain WHERE id=? AND revision=? AND status<>'SENDING'").bind(id,revision).run()).meta.changes === 1;
  }
  async claim(now: string): Promise<ManagedDomain[]> {
    // Conditional UPDATE is atomic across cron invocations; leases recover interrupted runs.
    await this.db.prepare("UPDATE managed_domain SET status='FAILED',lease=NULL,lease_until=NULL WHERE status='SENDING' AND lease_until<=? AND attempts>=3").bind(now).run();
    const lease = crypto.randomUUID();
    const until = new Date(Date.parse(now)+600_000).toISOString();
    const { results } = await this.db.prepare(`UPDATE managed_domain SET status='SENDING',lease=?,lease_until=?,attempts=attempts+1
      WHERE id IN (SELECT id FROM managed_domain WHERE enabled=1 AND attempts<3 AND next_attempt_at<=?
        AND (status='PENDING' OR (status='SENDING' AND lease_until<=?)) ORDER BY next_attempt_at LIMIT 20)
      RETURNING ${columns}`).bind(lease,until,now,now).all<ManagedDomain>();
    return results;
  }
  async finish(domain: ManagedDomain, success: boolean, now: string): Promise<void> {
    const status = success ? "SENT" : domain.attempts >= 3 ? "FAILED" : "PENDING";
    const next = new Date(Date.parse(now)+domain.attempts*300_000).toISOString();
    await this.db.prepare(`UPDATE managed_domain SET status=?,next_attempt_at=?,sent_at=?,lease=NULL,lease_until=NULL,updated_at=?
      WHERE id=? AND revision=? AND status='SENDING' AND lease=?`).bind(status,next,success ? now : null,now,domain.id,domain.revision,domain.lease).run();
  }
}
