import { apiError,jsonResponse } from '@dinqor/worker-runtime';
import { SmsLoginError } from '../interfaces/sms-login.js';
import type { SmsLoginService } from '../services/sms-login-service.js';
import type { IdentityUser } from '../interfaces/identity-repository.js';
import { readJsonObject } from './http-input.js';

export async function handleSmsLoginRequest(request:Request,service:SmsLoginService,
  createTokenResponse:(user:IdentityUser)=>Promise<Response>,grant:(id:number)=>Promise<void>,
  adminOnly=false):Promise<Response|null> {
  const path=new URL(request.url).pathname;
  if(!['/api/auth/sms/config','/api/auth/sms/send','/api/auth/sms/login'].includes(path)) return null;
  let response:Response;
  try {
    if(path.endsWith('/config')) response=request.method==='GET'
      ? jsonResponse({code:200,message:'success',data:service.config()}) : apiError(405,'请求方法不支持');
    else if(request.method!=='POST') response=apiError(405,'请求方法不支持');
    else {
      const input=await readJsonObject(request,2048);
      if(input instanceof Response) response=input;
      else {
        const ip=request.headers.get('x-dinqor-client-ip')?.slice(0,128)||'unknown';
        if(path.endsWith('/send')) response=jsonResponse({code:200,message:'success',data:await service.send(input.phone,input.consent,ip)});
        else {
          const user=await service.login(input.phone,input.code,input.challenge,input.consent,ip,adminOnly);
          if(!adminOnly) await grant(user.id);
          response=await createTokenResponse(user);
        }
      }
    }
  } catch(error) {
    response=error instanceof SmsLoginError ? apiError(error.status,error.message) : apiError(503,'短信服务暂不可用，请稍后重试');
  }
  response.headers.set('cache-control','no-store');
  if(response.status===429) response.headers.set('retry-after','60');
  return response;
}
