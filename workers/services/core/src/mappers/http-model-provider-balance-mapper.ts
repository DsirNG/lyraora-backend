import type {
  ModelProviderBalancePort,
  ModelProviderBalanceQuery,
  ModelProviderBalanceResult,
} from "../interfaces/model-provider-balance.js";

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 256 * 1024;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function roundMoney(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function redactText(value: unknown, secrets: Array<string | null | undefined>, maxLength = 300): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  let text = String(value);
  for (const secret of secrets) {
    if (secret && secret.length >= 4) text = text.split(secret).join("[REDACTED]");
  }
  return text
    .replace(/Bearer\s+[^\s"',;<>]+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk|nap)_[A-Za-z0-9_-]{6,}/g, "[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{6,}/g, "[REDACTED]")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .trim()
    .slice(0, maxLength) || undefined;
}

function parseOrigin(baseUrl: string): string | null {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

async function fetchJson(
  transport: typeof fetch,
  url: string,
  headers: Record<string, string>,
): Promise<{ ok: boolean; status: number; body: Record<string, unknown>; rawText: string }> {
  const response = await transport(url, {
    method: "GET",
    headers: { Accept: "application/json", ...headers },
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  let rawText = "";
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_BODY_BYTES) {
          await reader.cancel();
          break;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total > MAX_BODY_BYTES ? MAX_BODY_BYTES : total);
    let offset = 0;
    for (const chunk of chunks) {
      const slice = chunk.byteLength + offset > merged.byteLength
        ? chunk.subarray(0, merged.byteLength - offset)
        : chunk;
      merged.set(slice, offset);
      offset += slice.byteLength;
      if (offset >= merged.byteLength) break;
    }
    rawText = new TextDecoder().decode(merged);
  }
  let body: Record<string, unknown> = {};
  try {
    body = asRecord(JSON.parse(rawText));
  } catch {
    body = {};
  }
  return { ok: response.ok, status: response.status, body, rawText };
}

/** Queries live account/wallet balances from supported model provider APIs without leaking credentials. */
export class HttpModelProviderBalanceMapper implements ModelProviderBalancePort {
  constructor(private readonly transport: typeof fetch = fetch.bind(globalThis)) {}

  async query(input: ModelProviderBalanceQuery): Promise<ModelProviderBalanceResult> {
    const started = performance.now();
    const checkedAt = new Date().toISOString();
    const origin = parseOrigin(input.baseUrl);
    const secrets = [input.balanceToken, input.apiKey];
    const fail = (reason: string, message: string): ModelProviderBalanceResult => ({
      ok: false,
      supported: true,
      balanceProvider: input.balanceProvider,
      latencyMs: Math.round(performance.now() - started),
      checkedAt,
      reason,
      message,
    });

    if (!origin) return fail("invalid_base_url", "供应商 API 地址无效");

    try {
      if (input.balanceProvider === "NEW_API") {
        return await this.queryNewApi(origin, input, started, checkedAt, secrets, fail);
      }
      const key = input.balanceToken?.trim() || input.apiKey?.trim() || "";
      if (!key) return fail("credential_missing", "未配置可用于查询余额的 API 密钥");

      if (input.balanceProvider === "DEEPSEEK") {
        const res = await fetchJson(this.transport, `${origin}/user/balance`, { Authorization: `Bearer ${key}` });
        if (!res.ok) {
          return fail(`http_${res.status}`, redactText(asRecord(res.body.error).message ?? res.body.message, secrets) ?? `查询失败（HTTP ${res.status}）`);
        }
        const infos = Array.isArray(res.body.balance_infos) ? res.body.balance_infos : [];
        const preferred = infos.map(asRecord).find((item) => item.currency === "CNY") ?? asRecord(infos[0]);
        const remaining = finiteNumber(preferred.total_balance);
        if (remaining === null) return fail("invalid_payload", "供应商返回了无法解析的余额格式");
        return {
          ok: true,
          supported: true,
          balanceProvider: "DEEPSEEK",
          currency: typeof preferred.currency === "string" && preferred.currency ? preferred.currency : "CNY",
          remaining: roundMoney(remaining),
          used: null,
          total: null,
          requestCount: null,
          source: "/user/balance",
          latencyMs: Math.round(performance.now() - started),
          checkedAt,
        };
      }

      if (input.balanceProvider === "OPENROUTER") {
        const res = await fetchJson(this.transport, `${origin}/api/v1/credits`, { Authorization: `Bearer ${key}` });
        if (!res.ok) {
          return fail(`http_${res.status}`, redactText(asRecord(res.body.error).message ?? res.body.message, secrets) ?? `查询失败（HTTP ${res.status}）`);
        }
        const data = asRecord(res.body.data);
        const total = finiteNumber(data.total_credits);
        const used = finiteNumber(data.total_usage);
        if (total === null && used === null) return fail("invalid_payload", "供应商返回了无法解析的余额格式");
        const remaining = total !== null && used !== null ? roundMoney(Math.max(0, total - used)) : null;
        return {
          ok: true,
          supported: true,
          balanceProvider: "OPENROUTER",
          currency: "USD",
          remaining,
          used: used !== null ? roundMoney(used) : null,
          total: total !== null ? roundMoney(total) : null,
          requestCount: null,
          source: "/api/v1/credits",
          latencyMs: Math.round(performance.now() - started),
          checkedAt,
        };
      }

      if (input.balanceProvider === "MOONSHOT") {
        const res = await fetchJson(this.transport, `${origin}/v1/users/me/balance`, { Authorization: `Bearer ${key}` });
        if (!res.ok) {
          return fail(`http_${res.status}`, redactText(asRecord(res.body.error).message ?? res.body.message, secrets) ?? `查询失败（HTTP ${res.status}）`);
        }
        const data = asRecord(res.body.data);
        const remaining = finiteNumber(data.available_balance);
        if (remaining === null) return fail("invalid_payload", "供应商返回了无法解析的余额格式");
        return {
          ok: true,
          supported: true,
          balanceProvider: "MOONSHOT",
          currency: "CNY",
          remaining: roundMoney(remaining),
          used: null,
          total: null,
          requestCount: null,
          source: "/v1/users/me/balance",
          latencyMs: Math.round(performance.now() - started),
          checkedAt,
        };
      }

      if (input.balanceProvider === "SILICONFLOW") {
        const res = await fetchJson(this.transport, `${origin}/v1/user/info`, { Authorization: `Bearer ${key}` });
        if (!res.ok) {
          return fail(`http_${res.status}`, redactText(asRecord(res.body.error).message ?? res.body.message, secrets) ?? `查询失败（HTTP ${res.status}）`);
        }
        const data = asRecord(res.body.data);
        const remaining = finiteNumber(data.totalBalance ?? data.balance);
        if (remaining === null) return fail("invalid_payload", "供应商返回了无法解析的余额格式");
        return {
          ok: true,
          supported: true,
          balanceProvider: "SILICONFLOW",
          currency: "CNY",
          remaining: roundMoney(remaining),
          used: null,
          total: null,
          requestCount: null,
          source: "/v1/user/info",
          latencyMs: Math.round(performance.now() - started),
          checkedAt,
        };
      }

      return fail("unsupported_provider", "暂不支持该余额查询协议");
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      return fail(
        timedOut ? "timeout" : "network_error",
        timedOut ? "查询供应商余额超时，请稍后重试" : "连接供应商余额接口失败，请检查地址和网络",
      );
    }
  }

  private async queryNewApi(
    origin: string,
    input: ModelProviderBalanceQuery,
    started: number,
    checkedAt: string,
    secrets: Array<string | null | undefined>,
    fail: (reason: string, message: string) => ModelProviderBalanceResult,
  ): Promise<ModelProviderBalanceResult> {
    const panelToken = input.balanceToken?.trim() || "";
    const apiKey = input.apiKey?.trim() || "";
    if (!panelToken && !apiKey) {
      return fail("credential_missing", "请先配置面板访问令牌（nap_...）或 API 密钥");
    }

    if (panelToken) {
      const headers: Record<string, string> = { Authorization: `Bearer ${panelToken}` };
      const userId = input.balanceUserId?.trim();
      if (userId) headers["New-Api-User"] = userId;

      const [selfRes, statusRes] = await Promise.all([
        fetchJson(this.transport, `${origin}/api/user/self`, headers),
        fetchJson(this.transport, `${origin}/api/status`, {}).catch(() => null),
      ]);

      if (!selfRes.ok || selfRes.body.success === false) {
        const code = typeof selfRes.body.code === "string" ? selfRes.body.code : "";
        const scope = asRecord(selfRes.body.message_params).scope;
        if (code === "ACCESS_TOKEN_SCOPE_DENIED" || scope === "profile:read") {
          return fail(
            "scope_denied",
            "面板访问令牌缺少「个人资料 / profile:read」权限，请在供应商面板创建或编辑令牌时勾选该权限",
          );
        }
        const msg = redactText(selfRes.body.message ?? asRecord(selfRes.body.error).message, secrets);
        return fail(
          `http_${selfRes.status}`,
          msg || `面板余额查询失败（HTTP ${selfRes.status}）`,
        );
      }

      const data = asRecord(selfRes.body.data);
      const rawQuota = finiteNumber(data.quota);
      const rawUsed = finiteNumber(data.used_quota);
      const requestCount = finiteNumber(data.request_count);
      if (rawQuota === null && rawUsed === null) {
        return fail("invalid_payload", "面板返回了无法解析的额度数据结构");
      }
      const statusData = statusRes?.ok ? asRecord(statusRes.body.data) : {};
      const quotaPerUnit = finiteNumber(statusData.quota_per_unit) || 500_000;
      const currency = typeof statusData.currency_symbol === "string" && statusData.currency_symbol.includes("¥")
        ? "CNY"
        : "USD";
      const remaining = rawQuota !== null ? roundMoney(rawQuota / quotaPerUnit) : null;
      const used = rawUsed !== null ? roundMoney(rawUsed / quotaPerUnit) : null;
      const total = remaining !== null && used !== null ? roundMoney(remaining + used) : null;

      return {
        ok: true,
        supported: true,
        balanceProvider: "NEW_API",
        currency,
        remaining,
        used,
        total,
        requestCount: requestCount !== null ? Math.round(requestCount) : null,
        source: "/api/user/self",
        latencyMs: Math.round(performance.now() - started),
        checkedAt,
      };
    }

    // Fallback when no panel access token is set: query API-key-scoped billing endpoints.
    const subRes = await fetchJson(this.transport, `${origin}/v1/dashboard/billing/subscription`, {
      Authorization: `Bearer ${apiKey}`,
    });
    if (!subRes.ok) {
      const msg = redactText(asRecord(subRes.body.error).message ?? subRes.body.message, secrets);
      return fail(`http_${subRes.status}`, msg || `额度查询失败（HTTP ${subRes.status}），建议配置面板访问令牌`);
    }
    const hardLimit = finiteNumber(subRes.body.hard_limit_usd ?? subRes.body.system_hard_limit_usd);
    const unlimited = subRes.body.has_payment_method === true && hardLimit !== null && hardLimit >= 100_000_000;
    const today = new Date();
    const startDate = new Date(today.getTime() - 90 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const endDate = new Date(today.getTime() + 24 * 3600 * 1000).toISOString().slice(0, 10);
    const usageRes = await fetchJson(
      this.transport,
      `${origin}/v1/dashboard/billing/usage?start_date=${startDate}&end_date=${endDate}`,
      { Authorization: `Bearer ${apiKey}` },
    ).catch(() => null);
    const totalUsageCents = usageRes?.ok ? finiteNumber(usageRes.body.total_usage) : null;
    const used = totalUsageCents !== null ? roundMoney(totalUsageCents / 100) : null;
    const remaining = !unlimited && hardLimit !== null && used !== null ? roundMoney(Math.max(0, hardLimit - used)) : null;

    return {
      ok: true,
      supported: true,
      balanceProvider: "NEW_API",
      currency: "USD",
      remaining,
      used,
      total: !unlimited && hardLimit !== null ? roundMoney(hardLimit) : null,
      requestCount: null,
      unlimited,
      source: "/v1/dashboard/billing/subscription",
      latencyMs: Math.round(performance.now() - started),
      checkedAt,
    };
  }
}
