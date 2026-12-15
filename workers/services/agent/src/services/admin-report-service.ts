import type { AdminReportQuery } from "@dinqor/worker-runtime";
import type { AdminReportRepository } from "../interfaces/admin-report-repository.js";

const DEFAULT_REPORT_CACHE_TTL_MS = 60_000;
const MAX_REPORT_CACHE_ENTRIES = 64;

interface CachedReportEntry {
  expiresAt: number;
  promise: Promise<Record<string, unknown>>;
}

/** Short-lived isolate cache coalescing repeated admin dashboard views without exposing stale cross-filter data. */
export class AdminReportCache {
  private readonly entries = new Map<string, CachedReportEntry>();

  constructor(private readonly ttlMs = DEFAULT_REPORT_CACHE_TTL_MS) {}

  getOrLoad(key: string, loader: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
    if (this.ttlMs <= 0) return loader();
    const now = Date.now();
    const cached = this.entries.get(key);
    if (cached && cached.expiresAt > now) return cached.promise;
    if (cached) this.entries.delete(key);

    if (this.entries.size >= MAX_REPORT_CACHE_ENTRIES) {
      for (const [k, entry] of this.entries) {
        if (entry.expiresAt <= now) this.entries.delete(k);
      }
      if (this.entries.size >= MAX_REPORT_CACHE_ENTRIES) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey !== undefined) this.entries.delete(oldestKey);
      }
    }

    const promise = loader().catch((error) => {
      if (this.entries.get(key)?.promise === promise) this.entries.delete(key);
      throw error;
    });
    this.entries.set(key, { expiresAt: now + this.ttlMs, promise });
    return promise;
  }

  clear(): void {
    this.entries.clear();
  }
}

function reportCacheKey(view: "report" | "generations", q: AdminReportQuery): string {
  return JSON.stringify([view, q.scope, q.start, q.end, q.days, q.userId, q.size, q.offset]);
}

export class AdminReportService {
  private readonly cache: AdminReportCache;

  constructor(
    private readonly repository: AdminReportRepository,
    cache?: AdminReportCache,
  ) {
    this.cache = cache ?? new AdminReportCache();
  }

  report(query: AdminReportQuery) {
    return this.cache.getOrLoad(reportCacheKey("report", query), () => this.repository.report(query));
  }

  generationTasks(query: AdminReportQuery) {
    return this.cache.getOrLoad(reportCacheKey("generations", query), () => this.repository.generationTasks(query));
  }
}
