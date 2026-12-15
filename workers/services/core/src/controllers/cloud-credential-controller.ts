import { apiError, jsonResponse } from '@dinqor/worker-runtime';
import { SmsLoginError, type SmsLoginSettings } from '../interfaces/sms-login.js';
import type { CloudCredentialService } from '../services/cloud-credential-service.js';

export async function handleCloudCredentialImport(request: Request, env: SmsLoginSettings, authorize: () => Promise<number | Response>, service: CloudCredentialService) {
  if(new URL(request.url).pathname !== '/api/admin/cloud-credentials/import-phone')return null;
  const actor=await authorize();
  if(actor instanceof Response){actor.headers.set('cache-control','no-store');return actor;}
  if(request.method!=='POST'){const response=apiError(405,'请求方法不支持');response.headers.set('cache-control','no-store');return response;}
  let response: Response;
  try { response=jsonResponse({code:200,message:'success',data:await service.importLegacyPhone(env,actor)}); }
  catch(error) { response=error instanceof SmsLoginError?apiError(error.status,error.message):apiError(503,'云凭证导入失败'); }
  response.headers.set('cache-control','no-store');
  return response;
}
