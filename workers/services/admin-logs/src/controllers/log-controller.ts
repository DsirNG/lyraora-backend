import { adminSuccess, apiError, verifyServiceRequestToken } from "@dinqor/worker-runtime";
import { BadInput, type LogService } from "../services/log-service.js";

export type LogAuth = {LOG_WRITER_TOKEN?: string; LOG_OPERATOR_TOKEN?: string};

async function readInput(request: Request): Promise<Record<string,unknown>> {
  const reader = request.body?.getReader();
  if (!reader) throw new BadInput();
  const decoder = new TextDecoder();
  let bytes=0, text='';
  try {
    for (;;) {
      const {done,value}=await reader.read();
      if (done) break;
      bytes+=value.length;
      if (bytes>8192) throw new BadInput();
      text+=decoder.decode(value,{stream:true});
    }
    const value=JSON.parse(text+decoder.decode());
    if (!value || typeof value!=='object' || Array.isArray(value)) throw new BadInput();
    return value;
  } catch { throw new BadInput(); }
  finally { await reader.cancel().catch(()=>{});reader.releaseLock(); }
}

export async function handleLogs(request:Request, env:LogAuth, service:LogService):Promise<Response> {
  const url=new URL(request.url);
  const action=/^\/internal\/v1\/logs\/(ingest|list|clear)$/.exec(url.pathname)?.[1];
  if (!action || request.method!=='POST' || url.search) return apiError(404,'Route not found');
  const {LOG_WRITER_TOKEN:writer, LOG_OPERATOR_TOKEN:operator}=env;
  if (!writer || !operator || writer===operator || Math.min(writer.length,operator.length)<32) return apiError(503,'Log service not configured');
  const ingest=action==='ingest';
  const authenticated = await verifyServiceRequestToken(request.headers.get('x-dinqor-service-token'),'admin-logs',{
    INTERNAL_SERVICE_TOKEN:ingest?writer:operator,
  });
  if (!authenticated) return apiError(401,'Service authentication required');
  if (!ingest && (request.headers.get('x-user-role')!=='ADMIN' || !/^[1-9]\d{0,15}$/.test(request.headers.get('x-user-id')??'')))
    return apiError(403,'Admin authorization required');
  try {
    const input=await readInput(request);
    const data=ingest?await service.ingest(input):action==='list'?await service.list(input):await service.clear(input);
    if (!data) return apiError(429,'Daily log query budget reached');
    return adminSuccess(data);
  } catch(error) {
    if (error instanceof BadInput) return apiError(400,'Invalid log request');
    console.warn('admin.logs.store_unavailable');
    return apiError(503,'Log service unavailable');
  }
}
