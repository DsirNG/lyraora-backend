import type { Filter, LogStore, Sample } from "../interfaces/log-store.js";

const services = new Set(['core','agent','gateway','payment','platform-integration','content-automation','bloghtml-preview','sms']);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const hour = 3600000;
export class BadInput extends Error {}

function sanitize(input: unknown, now: number): Sample {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BadInput();
  const {occurredAt,service,method,route,status,latencyMs,traceId} = input as Sample;
  const at = Date.parse(occurredAt);
  if (typeof occurredAt !== 'string' || !Number.isFinite(at) || at > now + 60000 || at < now - 168 * hour ||
      !services.has(service) || typeof method !== 'string' || !/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(method) ||
      typeof route !== 'string' || !/^\/api\/[A-Za-z0-9_\-.*+:{}|/]{1,350}$/.test(route) ||
      !Number.isInteger(status) || status < 100 || status > 599 || !Number.isFinite(latencyMs) || latencyMs < 0) throw new BadInput();
  return {occurredAt:new Date(at).toISOString(),service,method,route,status,
    latencyMs: Math.min(86400000, Math.round(latencyMs)),traceId: typeof traceId === 'string' && uuid.test(traceId) ? traceId : ''};
}

export class LogService {
  constructor(private store: LogStore) {}

  async ingest(input: Record<string, unknown>, now = Date.now()) {
    if (typeof input.batch !== 'string' || !uuid.test(input.batch) || !Array.isArray(input.entries) ||
        input.entries.length < 1 || input.entries.length > 8) throw new BadInput();
    const entries = input.entries.map(item => sanitize(item,now));
    const accepted = await this.store.save(input.batch,entries,Math.floor(now/60000));
    return {accepted};
  }

  async list(input: Record<string, unknown>, now = Date.now()) {
    const {page=1,size=20,hours=24,service,statusGroup,level,keyword} = input;
    if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > 3001 ||
        typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > 100 ||
        typeof hours !== 'number' || ![1,6,24,168].includes(hours) ||
        (service !== undefined && (typeof service !== 'string' || !services.has(service))) ||
        (statusGroup !== undefined && (typeof statusGroup !== 'string' || !['slow','4xx','5xx'].includes(statusGroup))) ||
        (level !== undefined && (typeof level !== 'string' || !['WARN','ERROR','INFO'].includes(level))) ||
        (keyword !== undefined && (typeof keyword !== 'string' || keyword.length > 80))) throw new BadInput();
    const query: Filter = {page,size,service,statusGroup,level,keyword,since:new Date(now-hours*hour).toISOString()};
    const result = await this.store.read(query,Math.floor(now/86400000));
    if (!result) return null;
    const records = result.records.map(({route,...row})=>({...row,level:row.status >= 500 ? 'ERROR' : 'WARN',
      path:route,routePattern:route,requestId:'',userId:null,clientIp:'',userAgent:'',message:`HTTP ${row.status}`}));
    return {...result,records,page,size,source:'admin',sampled:true};
  }

  async clear(input: Record<string, unknown>, now = Date.now()) {
    const hours = input.olderThanHours;
    if (hours !== undefined && (typeof hours !== 'number' || !Number.isSafeInteger(hours) || hours <= 0 || hours > 168)) throw new BadInput();
    return {deleted: await this.store.clear(hours ? new Date(now-hours*hour).toISOString() : undefined)};
  }
}
