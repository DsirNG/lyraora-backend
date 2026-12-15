import { SmsLoginError, type SmsLoginSettings } from '../interfaces/sms-login.js';
import type { PhoneCredentialRepository } from '../interfaces/cloud-credential.js';

export interface CloudCredentialEnvironment {
  STORAGE_SERVICE_URL?: string;
  STORAGE_SERVICE_TOKEN?: string;
  STORAGE_ADMIN_TOKEN?: string;
}
/** Fixed-purpose service contract. Secrets never pass through browser responses or logs. */
export class HttpPhoneCredentialMapper implements PhoneCredentialRepository {
  constructor(private readonly env: CloudCredentialEnvironment, private readonly transport: typeof fetch = fetch.bind(globalThis)) {}
  private async request(method: 'GET' | 'POST', body?: string, actor?: number) {
    const token = method === 'POST' ? this.env.STORAGE_ADMIN_TOKEN : this.env.STORAGE_SERVICE_TOKEN;
    let base: URL;
    try {
      base = new URL(this.env.STORAGE_SERVICE_URL!);
      if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash || !token) throw new Error();
    } catch { throw new SmsLoginError(503, '云凭证服务尚未配置'); }
    try {
      const response = await this.transport(new URL('/v1/service-credentials/phone-login', base), {
        method, body, redirect: 'manual', signal: AbortSignal.timeout(8000),
        headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(actor ? {'x-admin-user-id': String(actor)} : {})},
      });
      if (response.status === 409) throw new SmsLoginError(409, '号码认证已绑定云凭证，请刷新查看');
      if (!response.ok) {
        console.warn('cloud-credential.upstream_http_error', { method, status: response.status });
        throw new Error(`upstream_http_${response.status}`);
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error('empty_body');
      const chunks: Uint8Array[]=[]; let size=0;
      try { for (;;) { const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>8192)throw new Error('body_too_large');chunks.push(value); } }
      finally { await reader.cancel().catch(()=>{}); }
      const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
      const result=JSON.parse(new TextDecoder().decode(bytes));
      if(result.code!==200) {
        console.warn('cloud-credential.upstream_code_error', { method, code: result.code });
        throw new Error(`upstream_code_${result.code}`);
      }
      return result.data;
    } catch(error) {
      if(error instanceof SmsLoginError)throw error;
      if (!(error instanceof Error && (error.message.startsWith('upstream_') || error.message === 'empty_body' || error.message === 'body_too_large'))) {
        console.warn('cloud-credential.transport_error', { method, name: error instanceof Error ? error.name : typeof error, message: error instanceof Error ? error.message.slice(0, 120) : '' });
      }
      throw new SmsLoginError(503,'云凭证服务暂不可用');
    }
  }
  async resolve<T extends SmsLoginSettings>(settings: T): Promise<T> {
    // Environments without a storage center retain their existing phone-login configuration.
    if (!this.env.STORAGE_SERVICE_URL) return settings;
    const credentials=await this.request('GET');
    if(credentials===null)return settings;
    if(!credentials || !['accessKeyId','accessKeySecret'].every(k=>typeof credentials[k]==='string' && credentials[k].length>0 && credentials[k].length<=256))
      throw new SmsLoginError(503,'云凭证格式无效');
    return {...settings, ALIYUN_PNVS_ACCESS_KEY_ID:credentials.accessKeyId, ALIYUN_PNVS_ACCESS_KEY_SECRET:credentials.accessKeySecret};
  }
  async importLegacy(settings: SmsLoginSettings, actor: number) {
    if(!settings.ALIYUN_PNVS_ACCESS_KEY_ID || !settings.ALIYUN_PNVS_ACCESS_KEY_SECRET)throw new SmsLoginError(400,'没有可导入的号码认证凭证');
    const result=await this.request('POST',JSON.stringify({accessKeyId:settings.ALIYUN_PNVS_ACCESS_KEY_ID,accessKeySecret:settings.ALIYUN_PNVS_ACCESS_KEY_SECRET}),actor);
    if(!result || typeof result.id!=='string' || !result.id)throw new SmsLoginError(503,'云凭证服务暂不可用');
    return {id:result.id};
  }
}
