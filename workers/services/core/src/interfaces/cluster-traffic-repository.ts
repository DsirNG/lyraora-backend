export interface TrafficBucketInput {
  minuteUtc: string;
  service: string;
  requests: number;
  status2xx: number;
  status4xx: number;
  status5xx: number;
  totalLatencyMs: number;
  maxLatencyMs: number;
}

export interface TrafficErrorSampleInput {
  occurredAt: string;
  traceId: string;
  service: string;
  method: string;
  routePattern: string;
  status: number;
  latencyMs: number;
  reason: string;
}

export interface ServiceTrafficRow {
  service: string;
  requests: number;
  status2xx: number;
  status4xx: number;
  status5xx: number;
  avgLatencyMs: number;
  maxLatencyMs: number;
}

export interface TrafficTimelinePoint {
  bucketUtc: string;
  requests: number;
  status4xx: number;
  status5xx: number;
  avgLatencyMs: number;
}

export interface TrafficErrorSampleRecord extends TrafficErrorSampleInput {
  id: number;
}

export interface ClusterTrafficReportData {
  byService: ServiceTrafficRow[];
  timeline: TrafficTimelinePoint[];
  recentErrors: TrafficErrorSampleRecord[];
}

export interface ClusterTrafficRepository {
  ingest(
    buckets: TrafficBucketInput[],
    errors: TrafficErrorSampleInput[],
    retentionCutoffIso: string,
  ): Promise<void>;
  report(
    sinceIso: string,
    groupByHour: boolean,
    errorLimit: number,
  ): Promise<ClusterTrafficReportData>;
}
