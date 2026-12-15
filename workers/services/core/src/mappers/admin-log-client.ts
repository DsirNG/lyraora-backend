import { apiError, adminSuccess } from '@dinqor/worker-runtime';

export type AdminLogConfig = { ADMIN_LOG_URL?:string; LOG_OPERATOR_TOKEN?:string };

/** Caller has already authenticated the live Core session and verified the current ADMIN role. */
export async function queryAdminLogs(env:AdminLogConfig, operator:number, action:'list'|'clear', input:Record<string,unknown>):Promise<Response> {
  const base=env.ADMIN_LOG_URL;
  const token=env.LOG_OPERATOR_TOKEN;
  const unavailable=()=>apiError(503,'管理日志服务暂不可用');
  if (!token || token.length<32 || !base || !/^https:\/\/dinqor-admin-logs\.[a-z0-9-]+\.workers\.dev$/.test(base)) return unavailable();
  try {
    const response=await fetch(`${base}/internal/v1/logs/${action}`,{
      method:'POST',body:JSON.stringify(input),redirect:'manual',signal:AbortSignal.timeout(5000),
      headers:{'content-type':'application/json','x-dinqor-service-token':token,'x-user-role':'ADMIN','x-user-id':String(operator)},
    });
    if (response.status===429) return apiError(429,'日志查询已达每日上限');
    if (response.status===400) return apiError(400,'日志查询参数无效');
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
      await response.body?.cancel();
      console.warn('core.admin_logs.rejected',response.status);
      return unavailable();
    }
    const payload=await response.json() as {code?:number;data?:{records?:unknown;deleted?:number;source?:string}};
    if (payload.code!==200 || !payload.data || (action==='list'
      ? payload.data.source!=='admin' || !Array.isArray(payload.data.records)
      : !Number.isSafeInteger(payload.data.deleted))) return unavailable();
    return adminSuccess(payload.data);
  } catch {
    console.warn('core.admin_logs.unavailable');
    return unavailable();
  }
}
