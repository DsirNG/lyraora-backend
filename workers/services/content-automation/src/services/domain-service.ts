import type { DomainInput, DomainRepository } from "../interfaces/domain-repository.js";
import type { EmailReminderMailPort } from "../interfaces/email-reminder-repository.js";
import type { DomainProviderRepository } from "../interfaces/domain-provider-repository.js";
export class DomainError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
function date(value: unknown): value is string {
  return typeof value === "string" && /^20\d{2}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
}
export function parseDomain(body: Record<string, unknown>): DomainInput {
  const text = (key: string, max: number) => {
    if (typeof body[key] !== "string" || (body[key] as string).length > max) throw new DomainError(400,"域名参数格式不正确");
    return (body[key] as string).trim();
  };
  const name = text("name",253).toLowerCase();
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(name)) throw new DomainError(400,"请输入有效域名（国际化域名请使用 Punycode）");
  if (!date(body.expiresOn) || !date(body.renewalOn) || body.renewalOn > body.expiresOn) throw new DomainError(400,"续期开放日期不能晚于到期日期");
  const recipient = text("recipient",254);
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(recipient)) throw new DomainError(400,"收件邮箱格式不正确");
  const renewalUrl = text("renewalUrl",2048);
  if (renewalUrl) {
    let parsed: URL;
    try { parsed = new URL(renewalUrl); } catch { throw new DomainError(400,"续期地址无效"); }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new DomainError(400,"续期地址必须使用 HTTPS 且不含凭据");
  }
  if (typeof body.enabled !== "boolean") throw new DomainError(400,"请选择提醒状态");
  const providerId = body.providerId ?? null;
  if (providerId !== null && (typeof providerId !== "string" || !/^[a-f0-9-]{36}$/.test(providerId))) throw new DomainError(400,"请选择有效域名商");
  return { name,providerId,registrar:text("registrar",100),expiresOn:body.expiresOn,renewalOn:body.renewalOn,recipient,renewalUrl,notes:text("notes",2000),enabled:body.enabled };
}
export class DomainService {
  constructor(private readonly repository: DomainRepository, private readonly mail: EmailReminderMailPort,
    private readonly providers?: DomainProviderRepository) {}
  async list() {
    const [rows,providers] = await Promise.all([this.repository.list(),this.providers?.list() ?? []]);
    const byId = new Map(providers.map(row => [row.id,row]));
    return { records: rows.map(({ lease: _lease, ...row }) => {
      const provider = row.providerId ? byId.get(row.providerId) : null;
      return provider ? {...row,registrar:provider.name,renewalUrl:provider.consoleUrl} : row;
    }) };
  }
  async save(id: string | undefined, body: Record<string, unknown>) {
    let value = body;
    if (body.providerId && this.providers) {
      const provider = typeof body.providerId === "string" ? await this.providers.find(body.providerId) : null;
      if (!provider) throw new DomainError(400,"所选域名商不存在，请刷新后重试");
      value = {...body,registrar:provider.name,renewalUrl:provider.consoleUrl};
    } else if (!id && this.providers) throw new DomainError(400,"请先新增并选择域名商");
    const input = parseDomain(value);
    const revision = id ? body.revision : 0;
    if (!Number.isSafeInteger(revision) || (id && Number(revision)<1)) throw new DomainError(400,"版本号无效");
    const key = id ?? crypto.randomUUID();
    if (!await this.repository.save(key,Number(revision),input,new Date().toISOString())) throw new DomainError(409,"域名重复、记录已变更、正在发送或已达 1000 条上限，请刷新后重试");
    return { id:key };
  }
  async saveBatch(body: Record<string, unknown>) {
    if (!Array.isArray(body.names)) throw new DomainError(400,"请提供域名列表");
    const uniqueNames: string[] = [];
    const seen = new Set<string>();
    for (const raw of body.names) {
      if (typeof raw !== "string") throw new DomainError(400,"域名参数格式不正确");
      const normalized = raw.trim().toLowerCase();
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      uniqueNames.push(normalized);
    }
    if (uniqueNames.length === 0) throw new DomainError(400,"请至少输入一个有效域名");
    if (uniqueNames.length > 100) throw new DomainError(400,"单次最多批量添加 100 个域名");
    let base = body;
    if (body.providerId && this.providers) {
      const provider = typeof body.providerId === "string" ? await this.providers.find(body.providerId) : null;
      if (!provider) throw new DomainError(400,"所选域名商不存在，请刷新后重试");
      base = { ...body, registrar: provider.name, renewalUrl: provider.consoleUrl };
    } else if (this.providers) {
      throw new DomainError(400,"请先新增并选择域名商");
    }
    const inputs = uniqueNames.map(name => {
      try { return parseDomain({ ...base, name }); }
      catch (error) {
        if (error instanceof DomainError && error.message.includes("请输入有效域名")) {
          throw new DomainError(400, `域名格式无效：${name}`);
        }
        throw error;
      }
    });
    const now = new Date().toISOString();
    const created: string[] = [];
    const skipped: string[] = [];
    for (const input of inputs) {
      const ok = await this.repository.save(crypto.randomUUID(), 0, input, now);
      if (ok) created.push(input.name);
      else skipped.push(input.name);
    }
    return { created, skipped, createdCount: created.length, skippedCount: skipped.length };
  }
  async remove(id: string, revision: unknown) {
    if (!Number.isSafeInteger(revision) || Number(revision)<1) throw new DomainError(400,"版本号无效");
    if (!await this.repository.remove(id,Number(revision))) throw new DomainError(409,"记录已变更或正在发送，请刷新后重试");
    return { id };
  }
  async processDue(now: Date) {
    const rows = await this.repository.claim(now.toISOString());
    await Promise.allSettled(rows.map(async row => {
      let success = false;
      try {
        const provider = row.providerId ? await this.providers?.find(row.providerId) : null;
        success = await this.mail.send(row.recipient,`域名续期提醒：${row.name}`,
          `域名：${row.name}\n注册商：${provider?.name ?? row.registrar}\n续期开放日期：${row.renewalOn}\n到期日期：${row.expiresOn}\n该域名已进入您设置的续期窗口，请登录注册商确认并完成续期。\n续期入口：${provider?.consoleUrl ?? row.renewalUrl}\n备注：${row.notes}\n\n完成后请在域名管理中更新日期。`,null);
      } catch { /* Persist a bounded retry without leaking vendor errors. */ }
      await this.repository.finish(row,success,now.toISOString());
    }));
  }
}
