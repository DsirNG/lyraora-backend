export type CloudflarePlanTier = "free" | "paid";
export type CloudflareAccountStatus = "ready" | "degraded" | "error" | "pending";

export interface CloudflareWorkerItem {
  name: string;
  modifiedOn: string | null;
}

export interface CloudflareWorkerDomainItem {
  hostname: string;
  service: string;
  environment: string | null;
  zoneName: string | null;
}

export interface CloudflarePagesItem {
  name: string;
  subdomain: string | null;
  domains: string[];
  latestDeploymentAt: string | null;
}

export interface CloudflareD1Item {
  id: string;
  name: string;
  fileSizeBytes: number | null;
  numTables: number | null;
  readQueriesToday: number | null;
  writeQueriesToday: number | null;
  rowsReadToday: number | null;
  rowsWrittenToday: number | null;
}

export interface CloudflareQuotaSnapshot {
  dateUtc: string;
  workersRequestsToday: number | null;
  workersRequestsLimit: number;
  workersErrorsToday: number | null;
  d1RowsReadToday: number | null;
  d1RowsReadLimit: number;
  d1RowsWrittenToday: number | null;
  d1RowsWrittenLimit: number;
  d1StorageBytes: number;
  d1StorageLimitBytes: number;
}

export interface CloudflareAccountSnapshot {
  syncedAt: string;
  accountId: string;
  accountName: string;
  workersSubdomain?: string | null;
  workers: CloudflareWorkerItem[];
  workerDomains?: CloudflareWorkerDomainItem[];
  pages: CloudflarePagesItem[];
  d1Databases: CloudflareD1Item[];
  quota: CloudflareQuotaSnapshot;
  warnings: string[];
}

export interface CloudflareAccountRecord {
  id: string;
  label: string;
  accountId: string;
  accountName: string;
  accountEmail: string;
  planTier: CloudflarePlanTier;
  status: CloudflareAccountStatus;
  hasToken: boolean;
  lastSyncedAt: string | null;
  lastError: string | null;
  snapshot: CloudflareAccountSnapshot | null;
  createdAt: string;
  updatedAt: string;
}

export interface CloudflareAccountInput {
  label: string;
  accountId?: string;
  accountEmail?: string;
  planTier?: CloudflarePlanTier;
  apiToken?: string;
}
