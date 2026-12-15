import type { DomainProvider, DomainProviderRepository, DomainCredentialCipher } from "../interfaces/domain-provider-repository.js";
import { DomainError } from "./domain-service.js";
const email = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
export function domainConsoleUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) throw new DomainError(400,"控制台地址无效");
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password) throw new Error();
    return url.href;
  } catch { throw new DomainError(400,"控制台地址必须是 HTTPS 且不含账号密码"); }
}
export function publicDomainProvider({encryptedPassword,...row}: DomainProvider) {
  return {...row,hasPassword:Boolean(encryptedPassword)};
}
export class DomainProviderService {
  constructor(private readonly repository: DomainProviderRepository,private readonly cipher: DomainCredentialCipher) {}
  async list() { return {records:(await this.repository.list()).map(publicDomainProvider)}; }
  async save(id: string | undefined, body: Record<string,unknown>) {
    const text = (key: string, max: number) => {
      const value = body[key];
      if (typeof value !== "string" || value.length > max) throw new DomainError(400,"域名商参数格式不正确");
      return value.trim();
    };
    const name = text("name",100), account = text("account",254), consoleUrl = domainConsoleUrl(body.consoleUrl);
    const defaultRecipient = text("defaultRecipient",254);
    if (!name || !account || /[\r\n]/.test(account) || (defaultRecipient && !email.test(defaultRecipient))) throw new DomainError(400,"请填写域名商名称、登录账号及有效通知邮箱");
    if (body.password !== undefined && (typeof body.password !== "string" || body.password.length > 1024)) throw new DomainError(400,"密码格式不正确");
    if (body.clearPassword !== undefined && typeof body.clearPassword !== "boolean") throw new DomainError(400,"清除密码参数无效");
    if (body.clearPassword && body.password) throw new DomainError(400,"不能同时设置和清除密码");
    const revision = id ? body.revision : 0;
    if (!Number.isSafeInteger(revision) || (id && Number(revision)<1)) throw new DomainError(400,"版本号无效");
    const existing = id ? await this.repository.find(id) : null;
    if (id && !existing) throw new DomainError(404,"域名商不存在");
    const key = id ?? crypto.randomUUID();
    let encryptedPassword = body.clearPassword ? null : existing?.encryptedPassword ?? null;
    // Empty input means preserve. Passwords are never trimmed or sent through list/save responses.
    if (typeof body.password === "string" && body.password.length) {
      try { encryptedPassword = await this.cipher.encrypt(key,body.password); }
      catch { throw new DomainError(503,"密码加密暂不可用，请检查服务加密配置"); }
    }
    const row = {id:key,name,account,consoleUrl,defaultRecipient,encryptedPassword,revision:Number(revision)+1};
    if (!await this.repository.save(row,Number(revision),new Date().toISOString())) throw new DomainError(409,"域名商账号重复、记录已更新或已达上限，请刷新后重试");
    return publicDomainProvider(row);
  }
  async reveal(id: string, actorId: number) {
    const row = await this.repository.find(id);
    if (!row) throw new DomainError(404,"域名商不存在");
    if (!row.encryptedPassword) throw new DomainError(404,"未保存密码");
    let password: string;
    try { password = await this.cipher.decrypt(id,row.encryptedPassword); }
    catch { throw new DomainError(503,"密码暂不可读取，请重新保存密码"); }
    await this.repository.recordCredentialRead(id,actorId,new Date().toISOString());
    return {password};
  }
  async remove(id: string, revision: unknown) {
    if (!Number.isSafeInteger(revision) || Number(revision)<1) throw new DomainError(400,"版本号无效");
    if (!await this.repository.remove(id,Number(revision))) throw new DomainError(409,"域名商仍有关联域名或记录已更新，请先解除关联并刷新");
    return {id};
  }
}
