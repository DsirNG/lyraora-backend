export type HeroSmsFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface HeroSmsClientOptions {
  apiKey: string;
  /** HeroSMS origin, defaults to https://hero-sms.com. */
  baseUrl?: string;
  fetch?: HeroSmsFetch;
  timeoutMs?: number;
}

export class HeroSmsError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "HeroSmsError";
    this.status = status;
    this.code = code;
  }
}

export type HeroSmsVerificationType = "sms" | "call" | "voice";

export interface HeroSmsOtp {
  id: string;
  smsCode: string | null;
  smsText: string | null;
  receivedAt?: string;
  type?: HeroSmsVerificationType | string;
  phoneFrom?: string;
  service?: string;
}

export interface HeroSmsActivation {
  id: string;
  status: number;
  phone: string;
  service: string;
  country: number;
  countryPhoneCode?: number;
  operator?: string;
  price: number;
  createdAt?: string;
  expiredAt?: string;
  verificationType?: string;
  subtype?: number;
  otpLast?: HeroSmsOtp | null;
  otpTotalCount?: number;
  currency?: number;
  canGetAnotherSms?: boolean;
}

export interface BuyActivationInput {
  service: string;
  country: number;
  amount?: number;
  operator?: string;
  phoneException?: string;
  maxPrice?: number;
  fixedPrice?: boolean;
  duration?: number;
  verificationType?: HeroSmsVerificationType;
}

export interface HeroSmsPageQuery {
  page?: number;
  size?: number;
  sort?: string;
  search?: string;
}

export interface HeroSmsActivationListQuery extends HeroSmsPageQuery {
  statuses?: number[];
  services?: string[];
  countries?: number[];
  verificationType?: HeroSmsVerificationType;
  from?: string;
  to?: string;
}

export interface HeroSmsOffersQuery {
  services?: string[];
  countries?: number[];
}

export interface HeroSmsExtendOption {
  duration: number | { value: number; unit: string };
  price: number;
}

export type LegacyStatusState =
  | "ready"
  | "wait_code"
  | "wait_retry"
  | "wait_resend"
  | "ok"
  | "cancel"
  | "unknown";

export interface LegacyStatus {
  raw: string;
  state: LegacyStatusState;
  code?: string;
  /** Provider activation status code (1/2/3/4/6/8). */
  status: number;
}

const DEFAULT_BASE_URL = "https://hero-sms.com";
const DEFAULT_TIMEOUT_MS = 15_000;

const LEGACY_SUCCESS_PREFIXES = [
  "ACCESS_BALANCE:",
  "ACCESS_NUMBER:",
  "ACCESS_READY",
  "ACCESS_RETRY_GET",
  "ACCESS_ACTIVATION",
  "ACCESS_CANCEL",
  "STATUS_WAIT_CODE",
  "STATUS_WAIT_RETRY",
  "STATUS_WAIT_RESEND",
  "STATUS_OK",
  "STATUS_CANCEL",
];

const LEGACY_ERROR_STATUS: Record<string, number> = {
  BAD_KEY: 401,
  NO_KEY: 401,
  BAD_ACTION: 404,
  NO_NUMBERS: 404,
  BAD_SERVICE: 422,
  WRONG_SERVICE: 422,
  WRONG_COUNTRY: 422,
  WRONG_CURRENCY: 422,
  WRONG_MAX_PRICE: 422,
  BAD_STATUS: 409,
  WRONG_ACTIVATION_ID: 404,
  NO_ACTIVATION: 404,
  EARLY_CANCEL_DENIED: 409,
  BANNED: 403,
  CHANNELS_LIMIT: 429,
  ERROR_SQL: 500,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function legacyErrorCode(raw: string): string | null {
  const text = raw.trim();
  if (!text) return "EMPTY_RESPONSE";
  if (LEGACY_SUCCESS_PREFIXES.some((prefix) => text === prefix || text.startsWith(prefix))) {
    return null;
  }
  const head = text.split(":", 1)[0]?.split(" ", 1)[0] ?? text;
  return head.slice(0, 64);
}

/** Parses a legacy `getStatus` text response into a normalized status. */
export function parseLegacyStatus(raw: string): LegacyStatus {
  const text = raw.trim();
  if (text.startsWith("STATUS_OK:")) {
    return { raw: text, state: "ok", code: text.slice("STATUS_OK:".length), status: 6 };
  }
  switch (text) {
    case "ACCESS_READY":
      return { raw: text, state: "ready", status: 1 };
    case "STATUS_WAIT_RETRY":
      return { raw: text, state: "wait_retry", status: 2 };
    case "STATUS_WAIT_RESEND":
      return { raw: text, state: "wait_resend", status: 3 };
    case "STATUS_WAIT_CODE":
      return { raw: text, state: "wait_code", status: 4 };
    case "STATUS_OK":
      return { raw: text, state: "ok", status: 6 };
    case "STATUS_CANCEL":
      return { raw: text, state: "cancel", status: 8 };
    default:
      return { raw: text, state: "unknown", status: 0 };
  }
}

function buildQuery(params: Record<string, unknown>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item === undefined || item === null) continue;
        search.append(key, String(item));
      }
    } else {
      search.append(key, String(value));
    }
  }
  return search.toString();
}

function normalizeBaseUrl(baseUrl: string | undefined): string {
  const raw = (baseUrl ?? DEFAULT_BASE_URL).trim() || DEFAULT_BASE_URL;
  return raw
    .replace(/\/+$/, "")
    .replace(/\/api\/v1$/i, "")
    .replace(/\/stubs\/handler_api\.php$/i, "")
    .replace(/\/+$/, "");
}

export class HeroSmsClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: HeroSmsFetch;
  private readonly timeoutMs: number;

  constructor(options: HeroSmsClientOptions) {
    const apiKey = options.apiKey?.trim();
    if (!apiKey) throw new HeroSmsError(503, "MISSING_API_KEY", "HeroSMS API key is not configured");
    this.apiKey = apiKey;
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  // ---- legacy SMS-Activate compatible handler ----

  private async legacy(action: string, params: Record<string, unknown> = {}, method: "GET" | "POST" = "GET"): Promise<string> {
    const query = buildQuery({ api_key: this.apiKey, action, ...params });
    const url = `${this.baseUrl}/stubs/handler_api.php?${query}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new HeroSmsError(503, "NETWORK_ERROR", error instanceof Error ? error.message : "HeroSMS request failed");
    }
    const text = (await response.text()).trim();
    if (!response.ok) {
      const code = legacyErrorCode(text) ?? `HTTP_${response.status}`;
      throw new HeroSmsError(response.status, code, text || `HeroSMS HTTP ${response.status}`);
    }
    // Directory actions return JSON on success and legacy text codes on failure.
    if ((action === "getServicesList" || action === "getCountries") && (text.startsWith("{") || text.startsWith("["))) {
      return text;
    }
    const code = legacyErrorCode(text);
    if (code) {
      throw new HeroSmsError(LEGACY_ERROR_STATUS[code] ?? 422, code, text);
    }
    return text;
  }

  async getBalance(): Promise<number> {
    const text = await this.legacy("getBalance");
    const value = Number(text.slice("ACCESS_BALANCE:".length));
    if (!Number.isFinite(value)) {
      throw new HeroSmsError(503, "INVALID_RESPONSE", `Unexpected balance response: ${text}`);
    }
    return value;
  }

  async getStatus(activationId: string): Promise<LegacyStatus> {
    return parseLegacyStatus(await this.legacy("getStatus", { id: activationId }));
  }

  async setStatus(activationId: string, status: 3 | 6 | 8): Promise<string> {
    return this.legacy("setStatus", { id: activationId, status });
  }

  async getStatusV2(activationId: string): Promise<unknown> {
    const text = await this.legacy("getStatusV2", { id: activationId });
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async getAllSms(activationId: string, query: { page?: number; size?: number } = {}): Promise<unknown> {
    const text = await this.legacy("getAllSms", { id: activationId, ...query });
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async getNumberV2(input: BuyActivationInput): Promise<unknown> {
    const text = await this.legacy("getNumberV2", {
      service: input.service,
      country: input.country,
      operator: input.operator,
      maxPrice: input.maxPrice,
      fixedPrice: input.fixedPrice,
      phoneException: input.phoneException,
      verificationType: input.verificationType,
    });
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async getCountries(): Promise<unknown> {
    const text = await this.legacy("getCountries");
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async getServicesList(country?: number, lang?: string): Promise<unknown> {
    const text = await this.legacy("getServicesList", { country, lang });
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async getOperators(country?: number): Promise<unknown> {
    const text = await this.legacy("getOperators", { country });
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async getRentNumber(input: { service: string; country: number; duration: number; operator?: string; currency?: number }): Promise<unknown> {
    const text = await this.legacy("getRentNumber", input);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async getRentServicesAndCountries(country: number, duration?: number): Promise<unknown> {
    const text = await this.legacy("getRentServicesAndCountries", { country, duration });
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  // ---- REST v1 ----

  private async rest<T>(
    path: string,
    options: { method?: string; query?: Record<string, unknown>; body?: unknown } = {},
  ): Promise<T> {
    const query = options.query ? buildQuery(options.query) : "";
    const url = `${this.baseUrl}/api/v1${path}${query ? `?${query}` : ""}`;
    const headers: Record<string, string> = {
      Authorization: `ApiKey ${this.apiKey}`,
      Accept: "application/json",
    };
    const init: RequestInit = {
      method: options.method ?? "GET",
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    let response: Response;
    try {
      response = await this.fetchImpl(url, init);
    } catch (error) {
      throw new HeroSmsError(503, "NETWORK_ERROR", error instanceof Error ? error.message : "HeroSMS request failed");
    }
    const text = await response.text();
    let payload: unknown = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }
    if (!response.ok) {
      let code = `HTTP_${response.status}`;
      let message = text.slice(0, 300) || `HeroSMS HTTP ${response.status}`;
      if (isRecord(payload)) {
        if (typeof payload.code === "string" || typeof payload.code === "number") code = String(payload.code);
        else if (typeof payload.title === "string") code = payload.title;
        else if (typeof payload.error === "string") code = payload.error;
        if (typeof payload.message === "string") message = payload.message;
        else if (typeof payload.details === "string" && payload.details) message = payload.details;
        else if (typeof payload.detail === "string" && payload.detail) message = payload.detail;
        else if (typeof payload.title === "string") message = payload.title;
        if (payload.errors !== undefined) {
          const detail = JSON.stringify(payload.errors).slice(0, 240);
          if (detail && !message.includes(detail)) message = `${message}: ${detail}`.slice(0, 300);
        }
        const dataObj = isRecord(payload.data) ? payload.data : null;
        const minPrice = payload.minPrice ?? payload.min_price ?? dataObj?.minPrice ?? dataObj?.min_price;
        if ((typeof minPrice === "number" || typeof minPrice === "string") && Number.isFinite(Number(minPrice))) {
          const tag = `minPrice=${minPrice}`;
          if (!message.includes(String(minPrice))) message = `${message} (${tag})`.slice(0, 300);
        }
      }
      throw new HeroSmsError(response.status, code, message);
    }
    if (payload === null && text) {
      throw new HeroSmsError(503, "INVALID_RESPONSE", `HeroSMS returned non-JSON response for ${path}`);
    }
    return payload as T;
  }

  async buyActivation(input: BuyActivationInput): Promise<HeroSmsActivation[]> {
    const payload = await this.rest<{ data?: HeroSmsActivation[] }>("/activations", {
      method: "POST",
      body: {
        service: input.service,
        country: input.country,
        amount: input.amount ?? 1,
        ...(input.operator ? { operator: input.operator } : {}),
        ...(input.phoneException ? { phoneException: input.phoneException } : {}),
        ...(input.maxPrice !== undefined ? { maxPrice: input.maxPrice } : {}),
        ...(input.fixedPrice !== undefined ? { fixedPrice: input.fixedPrice } : {}),
        ...(input.duration !== undefined ? { duration: input.duration } : {}),
        ...(input.verificationType ? { verificationType: input.verificationType } : {}),
      },
    });
    return Array.isArray(payload?.data) ? payload.data : [];
  }

  async listActivations(query: HeroSmsActivationListQuery = {}): Promise<{ data: HeroSmsActivation[]; meta?: unknown }> {
    const payload = await this.rest<{ data?: HeroSmsActivation[]; meta?: unknown }>("/activations", {
      query: {
        page: query.page,
        size: query.size,
        sort: query.sort,
        search: query.search,
        verificationType: query.verificationType,
        from: query.from,
        to: query.to,
        "statuses[]": query.statuses,
        "services[]": query.services,
        "countries[]": query.countries,
      },
    });
    return { data: Array.isArray(payload?.data) ? payload.data : [], meta: payload?.meta };
  }

  async getActivationHistory(query: HeroSmsActivationListQuery = {}): Promise<{ data: unknown[]; meta?: unknown }> {
    const payload = await this.rest<{ data?: unknown[]; meta?: unknown }>("/activations/history", {
      query: {
        from: query.from,
        to: query.to,
        page: query.page,
        size: query.size,
        sort: query.sort,
        search: query.search,
        "statuses[]": query.statuses,
        "services[]": query.services,
        "countries[]": query.countries,
      },
    });
    return { data: Array.isArray(payload?.data) ? payload.data : [], meta: payload?.meta };
  }

  async getLastOtp(activationId: string): Promise<HeroSmsOtp | null> {
    const payload = await this.rest<{ data?: HeroSmsOtp | null }>(`/activations/${encodeURIComponent(activationId)}/otp/last`);
    return payload?.data ?? null;
  }

  async listOtps(activationId: string, query: HeroSmsPageQuery = {}): Promise<{ data: HeroSmsOtp[]; meta?: unknown }> {
    const payload = await this.rest<{ data?: HeroSmsOtp[]; meta?: unknown }>(
      `/activations/${encodeURIComponent(activationId)}/otp`,
      { query: { page: query.page, size: query.size, sort: query.sort } },
    );
    return { data: Array.isArray(payload?.data) ? payload.data : [], meta: payload?.meta };
  }

  async finishActivation(activationId: string): Promise<void> {
    await this.rest<unknown>(`/activations/${encodeURIComponent(activationId)}/finish`, { method: "POST" });
  }

  async cancelActivation(activationId: string): Promise<void> {
    await this.rest<unknown>(`/activations/${encodeURIComponent(activationId)}`, { method: "DELETE" });
  }

  async replaceActivation(activationId: string): Promise<HeroSmsActivation | null> {
    const payload = await this.rest<{ data?: HeroSmsActivation | HeroSmsActivation[] }>(
      `/activations/${encodeURIComponent(activationId)}/replace`,
      { method: "POST" },
    );
    const data = payload?.data;
    return Array.isArray(data) ? (data[0] ?? null) : (data ?? null);
  }

  async getReactivateOptions(activationId: string): Promise<HeroSmsExtendOption[]> {
    const payload = await this.rest<{ data?: { options?: HeroSmsExtendOption[] } }>(
      `/activations/${encodeURIComponent(activationId)}/reactivate/options`,
    );
    return Array.isArray(payload?.data?.options) ? payload.data.options : [];
  }

  async reactivateActivation(activationId: string, duration?: number): Promise<void> {
    await this.rest<unknown>(`/activations/${encodeURIComponent(activationId)}/reactivate`, {
      method: "POST",
      body: duration !== undefined ? { duration } : {},
    });
  }

  async getProlongOptions(activationId: string): Promise<HeroSmsExtendOption[]> {
    const payload = await this.rest<{ data?: { options?: HeroSmsExtendOption[] } }>(
      `/activations/${encodeURIComponent(activationId)}/prolong/options`,
    );
    return Array.isArray(payload?.data?.options) ? payload.data.options : [];
  }

  async prolongActivation(activationId: string, duration: number): Promise<void> {
    await this.rest<unknown>(`/activations/${encodeURIComponent(activationId)}/prolong`, {
      method: "POST",
      body: { duration },
    });
  }

  async getProlongHistory(activationId: string): Promise<unknown[]> {
    const payload = await this.rest<{ data?: unknown[] }>(
      `/activations/${encodeURIComponent(activationId)}/prolong/history`,
    );
    return Array.isArray(payload?.data) ? payload.data : [];
  }

  async getOffers(
    verificationType: HeroSmsVerificationType,
    query: HeroSmsOffersQuery = {},
  ): Promise<{ data: Record<string, unknown>; meta?: unknown }> {
    const payload = await this.rest<{ data?: Record<string, unknown>; meta?: unknown }>(
      `/activations/offers/${encodeURIComponent(verificationType)}`,
      {
        query: {
          "services[]": query.services,
          "countries[]": query.countries,
        },
      },
    );
    return { data: payload?.data ?? {}, meta: payload?.meta };
  }

  async getStats(date?: string): Promise<unknown> {
    const payload = await this.rest<{ data?: unknown }>("/activations/stats", { query: { date } });
    return payload?.data ?? null;
  }

  async getCustomDurations(): Promise<unknown> {
    return this.rest<unknown>("/classifiers/activations/custom-durations");
  }
}
