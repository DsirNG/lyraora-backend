import { SmsLoginError, type SmsLoginSettings, type SmsProvider } from '../interfaces/sms-login.js';

const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g,c=>`%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const unavailable = () => new SmsLoginError(503,'短信服务暂不可用，请稍后重试');
/** PNVS RPC adapter uses Workers Web Crypto; never retries a paid send or exposes vendor errors. */
export class AliyunSmsProvider implements SmsProvider {
  constructor(private readonly env: SmsLoginSettings, private readonly transport: typeof fetch = fetch.bind(globalThis),
    private readonly now: () => number = Date.now) {}
  private async call(action: string, input: Record<string,string>) {
    const parameters: Record<string,string> = {
      Action:action,Version:'2017-05-25',Format:'JSON',RegionId:'cn-hangzhou',
      AccessKeyId:this.env.ALIYUN_PNVS_ACCESS_KEY_ID!,SignatureMethod:'HMAC-SHA1',SignatureVersion:'1.0',
      SignatureNonce:crypto.randomUUID(),Timestamp:new Date(this.now()).toISOString().replace(/\.\d{3}Z$/,'Z'),
      SchemeName:this.env.ALIYUN_PNVS_SCHEME_NAME || 'DinQorAI',CountryCode:'86',...input,
    };
    const canonical = Object.keys(parameters).sort().map(key=>`${encode(key)}=${encode(parameters[key])}`).join('&');
    const key = await crypto.subtle.importKey('raw',new TextEncoder().encode(`${this.env.ALIYUN_PNVS_ACCESS_KEY_SECRET}&`),
      {name:'HMAC',hash:'SHA-1'},false,['sign']);
    const signature = new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(`POST&%2F&${encode(canonical)}`)));
    const payload = new URLSearchParams({...parameters,Signature:btoa(String.fromCharCode(...signature))});
    try {
      const response = await this.transport('https://dypnsapi.aliyuncs.com/',{
        method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:payload,
        signal:AbortSignal.timeout(10000),redirect:'manual',
      });
      if (!response.ok || Number(response.headers.get('content-length')) > 65536) throw unavailable();
      const reader = response.body?.getReader();
      if (!reader) throw unavailable();
      const chunks: Uint8Array[]=[];let length=0;
      while (true) { const part=await reader.read();if(part.done) break; length+=part.value.length;
        if(length>65536) { await reader.cancel();throw unavailable(); } chunks.push(part.value); }
      const bytes=new Uint8Array(length);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
      const body=JSON.parse(new TextDecoder().decode(bytes));
      if (['BUSINESS_LIMIT_CONTROL','FREQUENCY_FAIL'].includes(body.Code)) throw new SmsLoginError(429,'操作过于频繁，请稍后再试');
      if (body.Code !== 'OK' || body.Success !== true) throw unavailable();
      return body.Model;
    } catch (error) { if(error instanceof SmsLoginError) throw error; throw unavailable(); }
  }
  async send(phone: string, challenge: string) {
    await this.call('SendSmsVerifyCode',{
      PhoneNumber:phone,OutId:challenge,SignName:this.env.ALIYUN_PNVS_SIGN_NAME!,TemplateCode:this.env.ALIYUN_PNVS_TEMPLATE_CODE!,
      TemplateParam:JSON.stringify({code:'##code##',min:'5'}),CodeLength:'6',CodeType:'1',ValidTime:'300',Interval:'60',
      DuplicatePolicy:'1',ReturnVerifyCode:'false',AutoRetry:'0',
    });
  }
  async check(phone: string, code: string, challenge: string) {
    return (await this.call('CheckSmsVerifyCode',{PhoneNumber:phone,VerifyCode:code,OutId:challenge}))?.VerifyResult === 'PASS';
  }
}
