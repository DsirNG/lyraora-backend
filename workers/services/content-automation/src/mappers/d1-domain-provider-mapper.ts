import type { D1Binding } from "@dinqor/worker-runtime";
import type { DomainProvider, DomainProviderRepository } from "../interfaces/domain-provider-repository.js";
const columns = "id,name,console_url AS consoleUrl,account,default_recipient AS defaultRecipient,encrypted_password AS encryptedPassword,revision";
export class D1DomainProviderMapper implements DomainProviderRepository {
  constructor(private readonly db: D1Binding) {}
  async list() {
    return (await this.db.prepare(`SELECT ${columns} FROM domain_provider ORDER BY name,account`).all<DomainProvider>()).results;
  }
  find(id: string) { return this.db.prepare(`SELECT ${columns} FROM domain_provider WHERE id=?`).bind(id).first<DomainProvider>(); }
  async save(row: DomainProvider, expectedRevision: number, now: string) {
    const values = [row.name,row.consoleUrl,row.account,row.defaultRecipient,row.encryptedPassword,now];
    const statement = expectedRevision === 0
      ? this.db.prepare(`INSERT INTO domain_provider(name,console_url,account,default_recipient,encrypted_password,updated_at,id)
          SELECT ?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM domain_provider)<500 ON CONFLICT(name,account) DO NOTHING`).bind(...values,row.id)
      : this.db.prepare(`UPDATE domain_provider SET name=?,console_url=?,account=?,default_recipient=?,encrypted_password=?,updated_at=?,revision=revision+1
          WHERE id=? AND revision=? AND NOT EXISTS(SELECT 1 FROM domain_provider WHERE name=? AND account=? AND id<>?)`)
        .bind(...values,row.id,expectedRevision,row.name,row.account,row.id);
    return (await statement.run()).meta.changes === 1;
  }
  async remove(id: string, revision: number) {
    // Do not orphan domains or silently remove their saved renewal entry point.
    return (await this.db.prepare(`DELETE FROM domain_provider WHERE id=? AND revision=?
      AND NOT EXISTS(SELECT 1 FROM managed_domain WHERE provider_id=?)`).bind(id,revision,id).run()).meta.changes === 1;
  }
  async recordCredentialRead(id: string, actorId: number, now: string) {
    await this.db.prepare("INSERT INTO domain_provider_credential_audit(id,provider_id,actor_id,created_at) VALUES(?,?,?,?)")
      .bind(crypto.randomUUID(),id,actorId,now).run();
  }
}
