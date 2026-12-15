export type SystemLogLevel = "ERROR" | "WARN" | "INFO";

export interface SystemLogInput {
  occurredAt: string;
  level: SystemLogLevel;
  service: string;
  method: string;
  path: string;
  routePattern: string;
  status: number;
  latencyMs: number;
  traceId: string;
  requestId?: string;
  userId?: number | null;
  clientIp?: string;
  userAgent?: string;
  message?: string;
}

export interface SystemLogRecord {
  id: number;
  occurredAt: string;
  level: SystemLogLevel;
  service: string;
  method: string;
  path: string;
  routePattern: string;
  status: number;
  latencyMs: number;
  traceId: string;
  requestId: string;
  userId: number | null;
  clientIp: string;
  userAgent: string;
  message: string;
}

export interface SystemLogQuery {
  page: number;
  size: number;
  sinceIso: string;
  service?: string;
  level?: SystemLogLevel;
  statusGroup?: "5xx" | "4xx" | "slow";
  keyword?: string;
}

export interface SystemLogListResult {
  records: SystemLogRecord[];
  total: number;
  page: number;
  size: number;
  summary: {
    total: number;
    errorCount: number;
    warnCount: number;
    slowCount: number;
  };
}

export interface SystemLogRepository {
  ingest(logs: SystemLogInput[], retentionCutoffIso: string): Promise<void>;
  list(query: SystemLogQuery): Promise<SystemLogListResult>;
  clear(olderThanIso?: string): Promise<number>;
}
