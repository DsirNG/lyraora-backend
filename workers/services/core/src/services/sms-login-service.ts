import { SmsLoginError, type SmsLoginRepository, type SmsLoginSettings, type SmsProvider } from '../interfaces/sms-login.js';

function safeUrl(raw?: string) {
  try { const url=new URL(raw!); return url.protocol==='https:' && !url.username && !url.password ? url.href : null; }
  catch { return null; }
}
export function maskMainlandPhone(phone: string): string {
  return `${phone.slice(0, 3)}****${phone.slice(-4)}`;
}

export interface VerifiedPhoneIdentity {
  phoneHash: string;
  phoneMasked: string;
  phoneTail: string;
}

export class SmsLoginService {
  constructor(private readonly repository: SmsLoginRepository,private readonly provider: SmsProvider,
    private readonly env: SmsLoginSettings,private readonly now:()=>number=Date.now) {}
  config() {
    const privacyUrl=safeUrl(this.env.ALIYUN_PNVS_PRIVACY_URL),termsUrl=safeUrl(this.env.ALIYUN_PNVS_TERMS_URL);
    const enabled=this.env.ALIYUN_PNVS_ENABLED==='true' && Boolean(privacyUrl && termsUrl
      && this.env.ALIYUN_PNVS_ACCESS_KEY_ID && this.env.ALIYUN_PNVS_ACCESS_KEY_SECRET
      && this.env.ALIYUN_PNVS_SIGN_NAME && this.env.ALIYUN_PNVS_TEMPLATE_CODE
      && new TextEncoder().encode(this.env.AUTH_PASSWORD_PEPPER || '').length>=32
      && new TextEncoder().encode(this.env.JWT_SECRET || '').length>=32);
    return {enabled,privacyUrl:enabled ? privacyUrl : null,termsUrl:enabled ? termsUrl : null};
  }
  private ready(phone: unknown,consent: unknown): asserts phone is string {
    if(!this.config().enabled) throw new SmsLoginError(503,'手机号登录尚未配置');
    if(typeof phone!=='string' || !/^1[3-9]\d{9}$/.test(phone)) throw new SmsLoginError(400,'请输入正确的中国大陆手机号');
    if(consent!==true) throw new SmsLoginError(400,'请先同意手机号登录协议');
  }
  private async digest(value:string) {
    const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(this.env.AUTH_PASSWORD_PEPPER!),{name:'HMAC',hash:'SHA-256'},false,['sign']);
    return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(`sms-login:v1:${value}`))),b=>b.toString(16).padStart(2,'0')).join('');
  }
  private async budget(scope:string,duration:number,limit:number,now:number) {
    const window=Math.floor(now/duration);
    if(!await this.repository.budget(`${scope}:${duration}:${window}`,(window+1)*duration,limit))
      throw new SmsLoginError(429,'操作过于频繁，请稍后再试');
  }
  async send(phone:unknown,consent:unknown,ip:string) {
    this.ready(phone,consent);
    const now=this.now(),hash=await this.digest(`phone:${phone}`),peer=await this.digest(`ip:${ip}`);
    await this.repository.cleanup(now);
    const configured=Number(this.env.ALIYUN_PNVS_DAILY_LIMIT || 100);
    const daily=Number.isInteger(configured)&&configured>0 ? Math.min(10000,configured) : 100;
    // Persist budgets before the external side effect; ambiguous provider failures are never retried.
    await this.budget(`phone:${hash}`,60000,1,now);
    await this.budget(`phone:${hash}`,3600000,5,now);
    await this.budget(`phone:${hash}`,86400000,10,now);
    await this.budget(`ip:${peer}`,3600000,30,now);
    await this.budget('global',86400000,daily,now);
    const challenge=crypto.randomUUID();
    if(!await this.repository.reserve(hash,challenge,now)) throw new SmsLoginError(429,'操作过于频繁，请稍后再试');
    try { await this.provider.send(phone,challenge);await this.repository.sent(challenge); }
    catch(error) { await this.repository.discard(challenge);throw error; }
    return {challenge,retryAfter:60,expiresIn:300};
  }
  async verifyPhoneCode(phone:unknown,code:unknown,challenge:unknown,consent:unknown,ip:string):Promise<VerifiedPhoneIdentity> {
    this.ready(phone,consent);
    if(typeof code!=='string'||!/^\d{6}$/.test(code)||typeof challenge!=='string'||!/^[a-f0-9-]{36}$/.test(challenge))
      throw new SmsLoginError(400,'验证码错误或已过期');
    const now=this.now(),hash=await this.digest(`phone:${phone}`),peer=await this.digest(`ip:${ip}`);
    await this.budget(`verify:${peer}`,60000,20,now);
    if(!await this.repository.claim(hash,challenge,now)) throw new SmsLoginError(400,'验证码错误或已过期');
    let passed:boolean;
    try { passed=await this.provider.check(phone,code,challenge); }
    catch(error) { await this.repository.release(challenge);throw error; }
    if(!passed) { await this.repository.release(challenge);throw new SmsLoginError(400,'验证码错误或已过期'); }
    if(!await this.repository.consume(challenge,this.now())) throw new SmsLoginError(400,'验证码错误或已过期');
    return {phoneHash:hash,phoneMasked:maskMainlandPhone(phone),phoneTail:phone.slice(-4)};
  }
  async login(phone:unknown,code:unknown,challenge:unknown,consent:unknown,ip:string,adminOnly=false) {
    const verified=await this.verifyPhoneCode(phone,code,challenge,consent,ip);
    let user=await this.repository.findUser(verified.phoneHash);
    if(adminOnly) {
      if(!user || user.status!==1 || user.role!=='ADMIN') throw new SmsLoginError(403,'无权访问');
      return user;
    }
    if(!user) user=await this.repository.createUser(verified.phoneHash,verified.phoneMasked,`phone_${crypto.randomUUID().replace(/-/g,'')}`,`Lyraora${verified.phoneTail}`)
      ?? await this.repository.findUser(verified.phoneHash);
    if(!user) throw new SmsLoginError(503,'账号暂时无法创建');
    if(user.status!==1) throw new SmsLoginError(403,'账号已被禁用，请联系管理员');
    if(!user.phoneMasked && this.repository.backfillPhoneMasked) {
      await this.repository.backfillPhoneMasked(user.id,verified.phoneMasked);
      user={...user,phoneMasked:verified.phoneMasked};
    }
    return user;
  }
}
