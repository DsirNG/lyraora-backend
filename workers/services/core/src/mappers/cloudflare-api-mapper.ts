import type {
  CloudflareAccountSnapshot,
  CloudflareD1Item,
  CloudflarePagesItem,
  CloudflareWorkerDomainItem,
  CloudflareWorkerItem,
} from "../interfaces/cloudflare-account.js";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";
const FREE_WORKERS_REQUESTS_DAILY = 100_000;
const FREE_D1_ROWS_READ_DAILY = 5_000_000;
const FREE_D1_ROWS_WRITTEN_DAILY = 100_000;
const FREE_D1_STORAGE_BYTES = 500 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function cfJson(
  path: string,
  apiToken: string,
  init: RequestInit = {},
  fetcher: typeof fetch = fetch,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null; error: string | null }> {
  try {
    const res = await fetcher(`${CF_API_BASE}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(8_000),
    });
    const body: unknown = await res.json().catch(() => null);
    if (!isRecord(body)) {
      return { ok: false, status: res.status, data: null, error: `HTTP ${res.status}` };
    }
    const errors = Array.isArray(body.errors)
      ? body.errors
          .map((e) => (isRecord(e) && typeof e.message === "string" ? e.message : null))
          .filter((m): m is string => Boolean(m))
      : [];
    const ok = res.ok && body.success !== false;
    return {
      ok,
      status: res.status,
      data: body,
      error: ok ? null : errors[0] || `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: err instanceof Error ? err.message : "Network error",
    };
  }
}

/** Resolves and validates the Cloudflare Account ID and official name using the read-only token. */
export async function resolveCloudflareAccountIdentity(
  apiToken: string,
  providedAccountId?: string,
  fetcher: typeof fetch = fetch,
): Promise<{ accountId: string; accountName: string }> {
  const cleanId = providedAccountId?.trim() || "";
  if (cleanId) {
    if (!/^[a-f0-9]{32}$/i.test(cleanId)) {
      throw new Error("Account ID 格式无效（需为 32 位十六进制字符串）");
    }
    const detail = await cfJson(`/accounts/${cleanId}`, apiToken, { method: "GET" }, fetcher);
    if (!detail.ok || !detail.data || !isRecord(detail.data.result)) {
      throw new Error(detail.error ? `Cloudflare 鉴权失败：${detail.error}` : "无法验证 Cloudflare 账号");
    }
    const result = detail.data.result;
    return {
      accountId: typeof result.id === "string" ? result.id : cleanId,
      accountName: typeof result.name === "string" ? result.name : cleanId,
    };
  }

  const list = await cfJson("/accounts?per_page=20", apiToken, { method: "GET" }, fetcher);
  if (!list.ok || !list.data || !Array.isArray(list.data.result) || list.data.result.length === 0) {
    throw new Error(list.error ? `Cloudflare 鉴权失败：${list.error}` : "未能从 Token 获取 Cloudflare 账号，请手动填写 Account ID");
  }
  const accounts = list.data.result.filter(isRecord);
  if (accounts.length > 1) {
    throw new Error(`该 Token 可访问 ${accounts.length} 个 Cloudflare 账号，请填写具体的 Account ID`);
  }
  const first = accounts[0];
  const id = typeof first.id === "string" ? first.id : "";
  const name = typeof first.name === "string" ? first.name : id;
  if (!id) throw new Error("未能解析 Cloudflare Account ID");
  return { accountId: id, accountName: name };
}

/** Syncs Workers, Pages, D1 inventory, and today's UTC free-tier quota consumption via read-only APIs. */
export async function syncCloudflareAccountSnapshot(
  accountId: string,
  apiToken: string,
  fallbackAccountName = "",
  fetcher: typeof fetch = fetch,
): Promise<CloudflareAccountSnapshot> {
  const syncedAt = new Date().toISOString();
  const dateUtc = syncedAt.slice(0, 10);
  const warnings: string[] = [];

  const graphqlQuery = `
    query AccountDailyQuota($accountTag: String!, $dateStart: Date!, $datetimeStart: Time!) {
      viewer {
        accounts(filter: { accountTag: $accountTag }) {
          workersInvocationsAdaptive(limit: 1000, filter: { datetime_geq: $datetimeStart }) {
            sum {
              requests
              errors
            }
          }
          d1AnalyticsAdaptiveGroups(limit: 100, filter: { date_geq: $dateStart }) {
            dimensions {
              databaseId
            }
            sum {
              readQueries
              writeQueries
              rowsRead
              rowsWritten
            }
          }
        }
      }
    }
  `;

  const [acctRes, workersRes, workerDomainsRes, subdomainRes, pagesRes, d1Res, gqlRes] = await Promise.all([
    cfJson(`/accounts/${accountId}`, apiToken, { method: "GET" }, fetcher),
    cfJson(`/accounts/${accountId}/workers/scripts`, apiToken, { method: "GET" }, fetcher),
    cfJson(`/accounts/${accountId}/workers/domains/records`, apiToken, { method: "GET" }, fetcher),
    cfJson(`/accounts/${accountId}/workers/subdomain`, apiToken, { method: "GET" }, fetcher),
    cfJson(`/accounts/${accountId}/pages/projects`, apiToken, { method: "GET" }, fetcher),
    cfJson(`/accounts/${accountId}/d1/database?per_page=100`, apiToken, { method: "GET" }, fetcher),
    cfJson(
      "/graphql",
      apiToken,
      {
        method: "POST",
        body: JSON.stringify({
          query: graphqlQuery,
          variables: {
            accountTag: accountId,
            dateStart: dateUtc,
            datetimeStart: `${dateUtc}T00:00:00Z`,
          },
        }),
      },
      fetcher,
    ),
  ]);

  if (!acctRes.ok && !workersRes.ok && !d1Res.ok) {
    throw new Error(acctRes.error || workersRes.error || d1Res.error || "Cloudflare API 请求失败");
  }

  const accountName =
    acctRes.ok && acctRes.data && isRecord(acctRes.data.result) && typeof acctRes.data.result.name === "string"
      ? acctRes.data.result.name
      : fallbackAccountName || accountId;

  const workers: CloudflareWorkerItem[] = [];
  if (workersRes.ok && workersRes.data && Array.isArray(workersRes.data.result)) {
    for (const row of workersRes.data.result) {
      if (!isRecord(row) || typeof row.id !== "string") continue;
      workers.push({
        name: row.id,
        modifiedOn: typeof row.modified_on === "string" ? row.modified_on : null,
      });
    }
  } else if (!workersRes.ok) {
    warnings.push(`Workers: ${workersRes.error || "permission denied"}`);
  }

  const workersSubdomain =
    subdomainRes.ok &&
    subdomainRes.data &&
    isRecord(subdomainRes.data.result) &&
    typeof subdomainRes.data.result.subdomain === "string"
      ? subdomainRes.data.result.subdomain
      : null;

  const workerDomains: CloudflareWorkerDomainItem[] = [];
  if (workerDomainsRes.ok && workerDomainsRes.data && Array.isArray(workerDomainsRes.data.result)) {
    for (const row of workerDomainsRes.data.result) {
      if (!isRecord(row) || typeof row.hostname !== "string" || typeof row.service !== "string") continue;
      workerDomains.push({
        hostname: row.hostname,
        service: row.service,
        environment: typeof row.environment === "string" ? row.environment : null,
        zoneName: typeof row.zone_name === "string" ? row.zone_name : null,
      });
    }
  }

  const pages: CloudflarePagesItem[] = [];
  if (pagesRes.ok && pagesRes.data && Array.isArray(pagesRes.data.result)) {
    for (const row of pagesRes.data.result) {
      if (!isRecord(row) || typeof row.name !== "string") continue;
      const latest = isRecord(row.latest_deployment) ? row.latest_deployment : null;
      pages.push({
        name: row.name,
        subdomain: typeof row.subdomain === "string" ? row.subdomain : null,
        domains: Array.isArray(row.domains)
          ? row.domains.filter((d): d is string => typeof d === "string")
          : [],
        latestDeploymentAt: latest && typeof latest.created_on === "string" ? latest.created_on : null,
      });
    }
  } else if (!pagesRes.ok) {
    warnings.push(`Pages: ${pagesRes.error || "permission denied"}`);
  }

  let workersRequestsToday: number | null = null;
  let workersErrorsToday: number | null = null;
  let d1RowsReadToday: number | null = null;
  let d1RowsWrittenToday: number | null = null;
  const d1UsageById = new Map<
    string,
    { readQueries: number; writeQueries: number; rowsRead: number; rowsWritten: number }
  >();

  const gqlAccount =
    gqlRes.ok &&
    gqlRes.data &&
    isRecord(gqlRes.data.data) &&
    isRecord(gqlRes.data.data.viewer) &&
    Array.isArray(gqlRes.data.data.viewer.accounts) &&
    isRecord(gqlRes.data.data.viewer.accounts[0])
      ? gqlRes.data.data.viewer.accounts[0]
      : null;

  if (gqlAccount) {
    if (Array.isArray(gqlAccount.workersInvocationsAdaptive)) {
      let reqTotal = 0;
      let errTotal = 0;
      for (const group of gqlAccount.workersInvocationsAdaptive) {
        if (!isRecord(group) || !isRecord(group.sum)) continue;
        if (typeof group.sum.requests === "number") reqTotal += group.sum.requests;
        if (typeof group.sum.errors === "number") errTotal += group.sum.errors;
      }
      workersRequestsToday = reqTotal;
      workersErrorsToday = errTotal;
    }
    if (Array.isArray(gqlAccount.d1AnalyticsAdaptiveGroups)) {
      let readTotal = 0;
      let writeTotal = 0;
      for (const group of gqlAccount.d1AnalyticsAdaptiveGroups) {
        if (!isRecord(group) || !isRecord(group.sum)) continue;
        const dbId =
          isRecord(group.dimensions) && typeof group.dimensions.databaseId === "string"
            ? group.dimensions.databaseId
            : "";
        const readQueries = typeof group.sum.readQueries === "number" ? group.sum.readQueries : 0;
        const writeQueries = typeof group.sum.writeQueries === "number" ? group.sum.writeQueries : 0;
        const rowsRead = typeof group.sum.rowsRead === "number" ? group.sum.rowsRead : 0;
        const rowsWritten = typeof group.sum.rowsWritten === "number" ? group.sum.rowsWritten : 0;
        readTotal += rowsRead;
        writeTotal += rowsWritten;
        if (dbId) {
          const prev = d1UsageById.get(dbId) ?? { readQueries: 0, writeQueries: 0, rowsRead: 0, rowsWritten: 0 };
          d1UsageById.set(dbId, {
            readQueries: prev.readQueries + readQueries,
            writeQueries: prev.writeQueries + writeQueries,
            rowsRead: prev.rowsRead + rowsRead,
            rowsWritten: prev.rowsWritten + rowsWritten,
          });
        }
      }
      d1RowsReadToday = readTotal;
      d1RowsWrittenToday = writeTotal;
    }
  } else {
    warnings.push(`Analytics: ${gqlRes.error || "unavailable"}`);
  }

  const d1Databases: CloudflareD1Item[] = [];
  let d1StorageBytes = 0;
  if (d1Res.ok && d1Res.data && Array.isArray(d1Res.data.result)) {
    for (const row of d1Res.data.result) {
      if (!isRecord(row) || typeof row.uuid !== "string") continue;
      const size = typeof row.file_size === "number" ? row.file_size : null;
      if (size != null) d1StorageBytes += size;
      const usage = d1UsageById.get(row.uuid);
      d1Databases.push({
        id: row.uuid,
        name: typeof row.name === "string" ? row.name : row.uuid,
        fileSizeBytes: size,
        numTables: typeof row.num_tables === "number" ? row.num_tables : null,
        readQueriesToday: usage ? usage.readQueries : d1RowsReadToday != null ? 0 : null,
        writeQueriesToday: usage ? usage.writeQueries : d1RowsWrittenToday != null ? 0 : null,
        rowsReadToday: usage ? usage.rowsRead : d1RowsReadToday != null ? 0 : null,
        rowsWrittenToday: usage ? usage.rowsWritten : d1RowsWrittenToday != null ? 0 : null,
      });
    }
  } else if (!d1Res.ok) {
    warnings.push(`D1: ${d1Res.error || "permission denied"}`);
  }

  return {
    syncedAt,
    accountId,
    accountName,
    workersSubdomain,
    workers,
    workerDomains,
    pages,
    d1Databases,
    quota: {
      dateUtc,
      workersRequestsToday,
      workersRequestsLimit: FREE_WORKERS_REQUESTS_DAILY,
      workersErrorsToday,
      d1RowsReadToday,
      d1RowsReadLimit: FREE_D1_ROWS_READ_DAILY,
      d1RowsWrittenToday,
      d1RowsWrittenLimit: FREE_D1_ROWS_WRITTEN_DAILY,
      d1StorageBytes,
      d1StorageLimitBytes: FREE_D1_STORAGE_BYTES,
    },
    warnings,
  };
}
