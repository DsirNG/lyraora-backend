import {
  AgentWebResearchError,
  type AgentWebConsoleAccount,
  type AgentWebConsoleAccountFetchResult,
  type AgentWebProviderSource,
  type AgentWebProviderUsage,
  type AgentWebResearchPort,
  type AgentWebSearchInput,
  type AgentWebUsageErrorCode,
  type AgentWebUsageFetchResult,
} from "../interfaces/agent-web-research-port.js";

const MAX_RESPONSE_BYTES = 512_000;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string => typeof value === "string" ? value : "";

/** Calls fixed Tavily endpoints with bounded, cancellable responses and sanitized failures. */
export class TavilyWebResearchMapper implements AgentWebResearchPort {
  constructor(private readonly apiKey: string, private readonly request: typeof fetch = fetch.bind(globalThis), private readonly timeoutMs = 15_000) {}

  async search(input: AgentWebSearchInput, signal: AbortSignal): Promise<AgentWebProviderSource[]> {
    const body = await this.post("search", {
      query: input.query, max_results: input.limit, search_depth: "basic",
      include_answer: false, include_raw_content: false,
      ...(input.timeRange ? { time_range: input.timeRange } : {}),
      ...(input.domains?.length ? { include_domains: input.domains } : {}),
    }, signal);
    if (!Array.isArray(body.results)) throw new AgentWebResearchError("WEB_INVALID_RESPONSE", "搜索服务返回了无效结果");
    return body.results.filter(record).slice(0, input.limit).map(item => ({
      title: text(item.title), url: text(item.url), snippet: text(item.content),
      publishedAt: text(item.published_date),
    }));
  }

  async read(url: string, signal: AbortSignal): Promise<AgentWebProviderSource> {
    const body = await this.post("extract", { urls: [url], extract_depth: "basic", format: "markdown", include_images: false }, signal);
    const item = Array.isArray(body.results) ? body.results.find(record) : undefined;
    if (!item || !text(item.raw_content).trim()) throw new AgentWebResearchError("WEB_PAGE_UNAVAILABLE", "无法读取此网页，可能需要登录或网站限制了访问");
    return { url: text(item.url) || url, title: text(item.title), content: text(item.raw_content) };
  }

  async images(input: AgentWebSearchInput, signal: AbortSignal) {
    const body = await this.post("search", { query: input.query, max_results: input.limit,
      search_depth: "basic", include_images: true, include_image_descriptions: true,
      include_answer: false, ...(input.domains?.length ? { include_domains: input.domains } : {}) }, signal);
    const candidates: {url:string;description?:string;sourceUrl?:string}[] = [];
    // Source-linked page images take precedence; retain compatibility with top-level image search results.
    for (const page of Array.isArray(body.results) ? body.results.filter(record) : []) {
      for (const image of Array.isArray(page.images) ? page.images : []) {
        const item: Record<string, unknown> = record(image) ? image : {url:image};
        if (text(item.url)) candidates.push({url:text(item.url),description:text(item.description),sourceUrl:text(page.url)});
      }
    }
    for (const image of Array.isArray(body.images) ? body.images : []) {
      const item: Record<string, unknown> = record(image) ? image : {url:image};
      if (text(item.url)) candidates.push({url:text(item.url),description:text(item.description),sourceUrl:text(item.source_url) || undefined});
    }
    return [...new Map(candidates.map(item=>[item.url,item])).values()].slice(0,input.limit);
  }

  async usage(signal: AbortSignal): Promise<AgentWebProviderUsage | null> {
    const result = await this.fetchUsage(signal);
    return result.usage;
  }

  async fetchUsage(signal: AbortSignal): Promise<AgentWebUsageFetchResult> {
    signal.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => controller.abort("timeout"), Math.min(this.timeoutMs, 8_000));
    try {
      const response = await this.request("https://api.tavily.com/usage", {
        method: "GET",
        headers: { authorization: `Bearer ${this.apiKey}`, accept: "application/json" },
        redirect: "manual",
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        return this.mapUsageHttpError(response.status);
      }
      if (!response.headers.get("content-type")?.toLowerCase().includes("application/json")) {
        await response.body?.cancel();
        return {
          ok: false,
          usage: null,
          statusCode: response.status,
          errorCode: "INVALID_RESPONSE",
          errorMessage: "Tavily 用量接口返回了非 JSON 格式",
        };
      }
      const parsed: unknown = await response.json();
      if (!record(parsed)) {
        return {
          ok: false,
          usage: null,
          statusCode: response.status,
          errorCode: "INVALID_RESPONSE",
          errorMessage: "Tavily 用量接口返回了无效结构",
        };
      }
      const account = record(parsed.account) ? parsed.account : null;
      const key = record(parsed.key) ? parsed.key : null;
      const num = (v: unknown): number | null => {
        if (typeof v === "number" && Number.isFinite(v)) return v;
        if (typeof v === "string" && v.trim() !== "") {
          const n = Number(v);
          if (Number.isFinite(n)) return n;
        }
        return null;
      };
      const planRaw = account?.current_plan ?? account?.plan_display_name ?? parsed.current_plan ?? parsed.plan_display_name;
      const usage: AgentWebProviderUsage = {
        currentPlan: typeof planRaw === "string" ? planRaw.trim() || null : null,
        planUsage: num(account?.plan_usage ?? parsed.usage),
        planLimit: num(account?.plan_limit ?? parsed.limit),
        keyUsage: num(key?.usage),
        keyLimit: num(key?.limit),
        searchUsage: num(account?.search_usage ?? key?.search_usage),
        extractUsage: num(account?.extract_usage ?? key?.extract_usage),
        paygoUsage: num(account?.paygo_usage ?? parsed.paygo_usage),
        paygoLimit: num(account?.paygo_limit ?? parsed.paygo_limit),
        crawlUsage: num(account?.crawl_usage ?? key?.crawl_usage),
        mapUsage: num(account?.map_usage ?? key?.map_usage),
        researchUsage: num(account?.research_usage ?? key?.research_usage),
      };
      return { ok: true, usage, statusCode: response.status };
    } catch {
      if (signal.aborted) {
        return {
          ok: false,
          usage: null,
          errorCode: "TIMEOUT",
          errorMessage: "查询 Tavily 用量已取消",
        };
      }
      if (controller.signal.aborted) {
        return {
          ok: false,
          usage: null,
          errorCode: "TIMEOUT",
          errorMessage: "查询 Tavily 用量超时，请稍后重试",
        };
      }
      return {
        ok: false,
        usage: null,
        errorCode: "UPSTREAM_ERROR",
        errorMessage: "无法连接 Tavily 用量接口，请稍后重试",
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }

  async fetchConsoleAccount(appSession: string, signal: AbortSignal): Promise<AgentWebConsoleAccountFetchResult> {
    signal.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => controller.abort("timeout"), Math.min(this.timeoutMs, 8_000));
    try {
      const cookieHeader = appSession.includes("=") ? appSession : `appSession=${appSession}`;
      const response = await this.request("https://app.tavily.com/api/account", {
        method: "GET",
        headers: {
          cookie: cookieHeader,
          accept: "application/json",
          referer: "https://app.tavily.com/home",
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        },
        redirect: "manual",
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400)) {
        console.warn("tavily.console-account.rejected", { status: response.status, chunked: appSession.includes("=") });
        await response.body?.cancel();
        return {
          ok: false,
          account: null,
          statusCode: response.status,
          errorCode: "SESSION_EXPIRED",
          errorMessage: "Tavily 控制台登录态已过期，请点击「授权同步」重新授权",
        };
      }
      if (!response.ok) {
        await response.body?.cancel();
        return {
          ok: false,
          account: null,
          statusCode: response.status,
          errorCode: response.status === 429 ? "RATE_LIMITED" : "UPSTREAM_ERROR",
          errorMessage: response.status === 429
            ? "Tavily 控制台接口请求过于频繁，请稍后重试"
            : `Tavily 控制台接口返回 HTTP ${response.status}`,
        };
      }
      if (!response.headers.get("content-type")?.toLowerCase().includes("application/json")) {
        await response.body?.cancel();
        return {
          ok: false,
          account: null,
          statusCode: response.status,
          errorCode: "SESSION_EXPIRED",
          errorMessage: "Tavily 控制台登录态已失效，请重新授权",
        };
      }
      const parsed: unknown = await response.json();
      if (!record(parsed)) {
        return {
          ok: false,
          account: null,
          statusCode: response.status,
          errorCode: "INVALID_RESPONSE",
          errorMessage: "Tavily 控制台接口返回了无效格式",
        };
      }
      const num = (v: unknown): number | null => {
        if (typeof v === "number" && Number.isFinite(v)) return v;
        if (typeof v === "string" && v.trim() !== "") {
          const n = Number(v);
          if (Number.isFinite(n)) return n;
        }
        return null;
      };
      const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
      const account: AgentWebConsoleAccount = {
        email: str(parsed.email),
        name: str(parsed.name),
        currentPlan: str(parsed.plan_display_name) ?? str(parsed.current_plan),
        usage: num(parsed.usage),
        limit: num(parsed.limit),
        addonLimit: num(parsed.addon_limit),
        paygoUsage: num(parsed.paygo_usage),
        paygoLimit: num(parsed.paygo_limit),
        lastReset: str(parsed.last_reset),
        resetCycle: str(parsed.reset_cycle),
      };
      if (account.usage === null && account.limit === null) {
        return {
          ok: false,
          account: null,
          statusCode: response.status,
          errorCode: "INVALID_RESPONSE",
          errorMessage: "Tavily 控制台返回中缺少用量字段",
        };
      }
      return { ok: true, account, statusCode: response.status };
    } catch {
      if (signal.aborted || controller.signal.aborted) {
        return {
          ok: false,
          account: null,
          errorCode: "TIMEOUT",
          errorMessage: "查询 Tavily 控制台用量超时，请稍后重试",
        };
      }
      return {
        ok: false,
        account: null,
        errorCode: "UPSTREAM_ERROR",
        errorMessage: "无法连接 Tavily 控制台接口，请稍后重试",
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }

  private mapUsageHttpError(status: number): AgentWebUsageFetchResult {
    let errorCode: AgentWebUsageErrorCode = "UPSTREAM_ERROR";
    let errorMessage = `Tavily 用量接口返回 HTTP ${status}`;
    if (status === 401) {
      errorCode = "UNAUTHORIZED";
      errorMessage = "API Key 无效或已失效，无法查询 Tavily 用量";
    } else if (status === 403) {
      errorCode = "FORBIDDEN";
      errorMessage = "当前 API Key 无权限访问 Tavily 用量接口";
    } else if (status === 429) {
      errorCode = "RATE_LIMITED";
      errorMessage = "Tavily 用量接口请求过于频繁，请稍后重试";
    }
    return { ok: false, usage: null, statusCode: status, errorCode, errorMessage };
  }

  private async post(path: "search" | "extract", body: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
    signal.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => controller.abort("timeout"), this.timeoutMs);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await this.request(`https://api.tavily.com/${path}`, {
        method: "POST", headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body), redirect: "manual", signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new AgentWebResearchError(response.status === 429 ? "WEB_RATE_LIMITED" : "WEB_PROVIDER_UNAVAILABLE",
          response.status === 429 ? "搜索服务请求过于频繁，请稍后重试" : "联网资料服务暂时不可用", response.status === 429 || response.status >= 500);
      }
      if (!response.headers.get("content-type")?.toLowerCase().includes("application/json") || !response.body) {
        await response.body?.cancel();
        throw new AgentWebResearchError("WEB_INVALID_RESPONSE", "搜索服务返回了无效结果");
      }
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let bytes = 0;
      let content = "";
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) throw new AgentWebResearchError("WEB_RESPONSE_TOO_LARGE", "网页资料过大，请缩小查询范围");
        content += decoder.decode(chunk.value, { stream: true });
      }
      const parsed: unknown = JSON.parse(content + decoder.decode());
      if (!record(parsed)) throw new AgentWebResearchError("WEB_INVALID_RESPONSE", "搜索服务返回了无效结果");
      return parsed;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof AgentWebResearchError) throw error;
      if (controller.signal.aborted) throw new AgentWebResearchError("WEB_TIMEOUT", "联网资料服务超时，请稍后重试", true);
      throw new AgentWebResearchError("WEB_PROVIDER_UNAVAILABLE", "联网资料服务暂时不可用", true);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      await reader?.cancel().catch(() => {});
      reader?.releaseLock();
    }
  }
}
