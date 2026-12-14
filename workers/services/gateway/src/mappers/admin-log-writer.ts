import { ROUTES } from '../routes.generated.js';

export type LogWriterConfig = { ADMIN_LOG_URL?: string; LOG_WRITER_TOKEN?: string };
type Entry = { occurredAt: string; service: string; method: string; routePattern: string; status: number; latencyMs: number; traceId: string };
const templates = new Set(ROUTES.map(route => route.path as string));

/** A bounded, best-effort diagnostic stream. Never transport a raw URL, response or actor. */
export async function sendLogSamples(env: LogWriterConfig, logs: Entry[]): Promise<void> {
  if (!logs.length) return;
  const token = env.LOG_WRITER_TOKEN;
  const base = env.ADMIN_LOG_URL;
  if (!token || token.length < 32 || !base || !/^https:\/\/dinqor-admin-logs\.[a-z0-9-]+\.workers\.dev$/.test(base)) {
    console.warn('gateway.logs.invalid_configuration');
    return;
  }
  const entries = logs.filter(log => templates.has(log.routePattern) && log.routePattern.startsWith('/api/'))
    .sort((a,b) => b.status-a.status || b.latencyMs-a.latencyMs).slice(0,8)
    .map(({occurredAt,service,method,routePattern,status,latencyMs,traceId}) => ({
      occurredAt,service,method,route:routePattern,status,latencyMs,
      traceId:/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(traceId) ? traceId : '',
    }));
  if (!entries.length) return;
  const body=JSON.stringify({batch:crypto.randomUUID(),entries});
  try {
    const res=await fetch(base+'/internal/v1/logs/ingest',{
      method:'POST',body,redirect:'manual',signal:AbortSignal.timeout(2500),
      headers:{'content-type':'application/json','x-dinqor-service-token':token},
    });
    if (!res.ok) console.warn('gateway.logs.delivery_failed',res.status);
    await res.body?.cancel();
  } catch { console.warn('gateway.logs.unavailable'); }
}
