export const DEFAULT_BEE_SMS_BASE_URL = "https://api.bee-sms.com";
export const BEE_SMS_HANDLER_PATH = "/stubs/handler_api.php";

export type BeeSetStatusCode = 1 | 3 | 6 | 8;

/**
 * Bee-SMS capability matrix for OTP activations.
 * Exposed so UI and service layers can gate unsupported operations by provider.
 */
export const BEE_CAPABILITIES = {
  verificationTypes: ["sms"],
  operators: false,
  phoneException: false,
  replace: false,
  prolong: false,
  reactivate: false,
  requestAnotherSms: false,
  cancelAfterCode: false,
} as const;

export interface BeeSmsClientOptions {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  referId?: string;
  fetchImpl?: typeof fetch;
}

export interface BeeSmsErrorInit {
  status: number;
  code: string;
  message: string;
  refundable: boolean;
  details?: string;
  info?: Record<string, unknown>;
  upstreamTitle?: string;
  minPrice?: number;
  restrictedUntil?: string;
}

/**
 * Bee-SMS protocol error.
 * `refundable` is true ONLY when the upstream explicitly rejected the request before creating a number
 * (NO_NUMBERS, WRONG_MAX_PRICE, NO_BALANCE, BAD_SERVICE, ...). Timeouts, network failures, SERVER_ERROR
 * and malformed responses are `refundable: false` because a number may already exist upstream.
 */
export class BeeSmsError extends Error {
  readonly status: number;
  readonly code: string;
  readonly refundable: boolean;
  readonly details?: string;
  readonly info?: Record<string, unknown>;
  readonly upstreamTitle?: string;
  readonly minPrice?: number;
  readonly restrictedUntil?: string;

  constructor(init: BeeSmsErrorInit) {
    super(init.message);
    this.name = "BeeSmsError";
    this.status = init.status;
    this.code = init.code;
    this.refundable = init.refundable;
    this.details = init.details;
    this.info = init.info;
    this.upstreamTitle = init.upstreamTitle;
    this.minPrice = init.minPrice;
    this.restrictedUntil = init.restrictedUntil;
  }
}

/** Returns true only when the supplier definitely did not place an order. */
export function isBeePurchaseRefundable(error: unknown): boolean {
  return error instanceof BeeSmsError && error.refundable;
}

export interface BeeActivation {
  id: string;
  phone: string;
  priceUsd: number;
  currency: number;
  countryCode: number;
  countryPhoneCode?: number;
  operator?: string;
  canGetAnotherSms?: boolean;
  activationTime?: string;
  activationEndTime?: string;
}

export interface BeeStatusText {
  state: "waiting" | "ok" | "cancel";
  code: string | null;
}

export interface BeeStatusV2 {
  verificationType: number;
  sms: {
    code: string | null;
    text: string | null;
    dateTime?: string | null;
  } | null;
}

export interface BeePriceOffer {
  country: number;
  service: string;
  priceUsd: number;
  count: number;
  physicalCount: number;
}

export interface BeeCountry {
  id: number;
  nameZh?: string;
  nameEn?: string;
  nameRu?: string;
}

export interface BeeServiceItem {
  code: string;
  name: string;
}

export interface BeeActiveActivation {
  id: string;
  serviceCode: string;
  phone: string;
  priceUsd: number;
  status: string;
  smsCode: string | null;
  smsText: string | null;
  activationTime?: string;
  countryCode?: number;
  canGetAnotherSms: boolean;
}

export interface BeeBuyInput {
  service: string;
  country: number;
  maxPriceUsd?: number;
}

interface RawResponse {
  status: number;
  text: string;
  json: unknown;
}

const TEXT_ERROR_CODES = new Set([
  "NO_KEY",
  "BAD_KEY",
  "BAD_ACTION",
  "BAD_SERVICE",
  "BAD_STATUS",
  "NO_NUMBERS",
  "NO_BALANCE",
  "NO_ACTIVATION",
  "BANNED",
  "CHANNELS_LIMIT",
  "SERVER_ERROR",
  "WRONG_MAX_PRICE",
]);

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_TIMEOUT_MS = 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function toNullableString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const num = Number(value);
    if (Number.isFinite(num)) return num;
  }
  return undefined;
}

function normalizeBaseUrl(input: string | undefined): string {
  const raw = (input || DEFAULT_BEE_SMS_BASE_URL).trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BeeSmsError({
      status: 500,
      code: "INVALID_BASE_URL",
      message: "Bee-SMS base URL is invalid",
      refundable: false,
    });
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname))) {
    throw new BeeSmsError({
      status: 500,
      code: "INVALID_BASE_URL",
      message: "Bee-SMS base URL must use HTTPS",
      refundable: false,
    });
  }
  const path = url.pathname.replace(/\/+$/, "").replace(/\/stubs\/handler_api\.php$/i, "");
  return `${url.origin}${path}`;
}

export class BeeSmsClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly referId?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: BeeSmsClientOptions) {
    this.apiKey = String(options.apiKey || "").trim();
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    const timeout = Number(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.timeoutMs = Number.isFinite(timeout) && timeout > 0 ? Math.min(timeout, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
    this.referId = options.referId?.trim() || undefined;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private sanitize(text: string, maxLength = 200): string {
    const stripped = this.apiKey ? text.split(this.apiKey).join("***") : text;
    return stripped.slice(0, maxLength);
  }

  private classifyError(params: {
    code: string;
    httpStatus: number;
    details?: string;
    info?: Record<string, unknown>;
    minPrice?: number;
    restrictedUntil?: string;
  }): BeeSmsError {
    const { code, httpStatus, details, info } = params;
    const upstreamTitle = code || undefined;
    const make = (status: number, normalizedCode: string, message: string, refundable: boolean) =>
      new BeeSmsError({
        status,
        code: normalizedCode,
        message,
        refundable,
        details: details !== undefined ? this.sanitize(details, 300) : undefined,
        info,
        upstreamTitle,
        minPrice: params.minPrice,
        restrictedUntil: params.restrictedUntil,
      });

    switch (code) {
      case "NO_KEY":
      case "BAD_KEY":
        return make(401, "BAD_KEY", "Bee-SMS API key is missing or invalid", true);
      case "NO_BALANCE":
        return make(402, "NO_BALANCE", "Bee-SMS account balance is insufficient", true);
      case "NO_NUMBERS":
        return make(404, "NO_NUMBERS", "No Bee-SMS numbers available for this service and country", true);
      case "BANNED":
        return make(403, "BANNED", "Bee-SMS account or service access is restricted", true);
      case "CHANNELS_LIMIT":
        return make(429, "CHANNELS_LIMIT", "Bee-SMS concurrent purchase limit reached", true);
      case "WRONG_MAX_PRICE":
        return make(400, "WRONG_MAX_PRICE", "Bee-SMS maximum price is below the current price", true);
      case "BAD_SERVICE":
        return make(422, "BAD_SERVICE", "Bee-SMS service or country is invalid", true);
      case "BAD_STATUS":
        return make(422, "BAD_STATUS", "Bee-SMS activation status value is invalid", true);
      case "UNPROCESSABLE_ENTITY":
        return make(422, "UNPROCESSABLE_ENTITY", "Bee-SMS request validation failed", true);
      case "NO_ACTIVATION":
      case "NOT_FOUND":
        return make(404, "NO_ACTIVATION", "Bee-SMS activation was not found", false);
      case "BAD_ACTION":
        return make(422, "BAD_ACTION", "Bee-SMS action is not supported", false);
      case "SERVER_ERROR":
        // Transient upstream failure may happen after an order is created; never treat as definite failure.
        return make(503, "SERVER_ERROR", "Bee-SMS upstream server error", false);
      default:
        break;
    }

    if (httpStatus === 401) return make(401, "BAD_KEY", "Bee-SMS API key is missing or invalid", true);
    if (httpStatus === 402) return make(402, "NO_BALANCE", "Bee-SMS account balance is insufficient", true);
    if (httpStatus === 403) return make(403, "BANNED", "Bee-SMS access is forbidden", false);
    if (httpStatus === 404) return make(404, "NO_ACTIVATION", "Bee-SMS activation was not found", false);
    if (httpStatus === 408 || httpStatus >= 500) {
      return make(503, "UPSTREAM_UNAVAILABLE", "Bee-SMS upstream is temporarily unavailable", false);
    }
    if (httpStatus === 429) return make(429, "RATE_LIMITED", "Bee-SMS request rate limit exceeded", false);
    return make(httpStatus >= 400 ? httpStatus : 502, code || "UNEXPECTED_RESPONSE", details || "Unexpected Bee-SMS response", false);
  }

  private parseTextError(text: string, httpStatus: number): BeeSmsError | null {
    const trimmed = text.trim();
    const colonIndex = trimmed.indexOf(":");
    const head = (colonIndex === -1 ? trimmed : trimmed.slice(0, colonIndex)).trim();
    if (!TEXT_ERROR_CODES.has(head)) return null;

    let minPrice: number | undefined;
    let restrictedUntil: string | undefined;
    let details: string | undefined;
    if (colonIndex !== -1) {
      const tail = trimmed.slice(colonIndex + 1).trim();
      details = tail || undefined;
      if (head === "WRONG_MAX_PRICE") minPrice = toFiniteNumber(tail);
      if (head === "BANNED" && tail) restrictedUntil = tail;
    }
    return this.classifyError({ code: head, httpStatus, details, minPrice, restrictedUntil });
  }

  private extractJsonError(json: unknown, httpStatus: number): BeeSmsError | null {
    if (!isRecord(json)) return null;
    if (typeof json.title === "string" && json.title.trim()) {
      const info = isRecord(json.info) ? json.info : undefined;
      const minPrice = toFiniteNumber(info?.min);
      let restrictedUntil: string | undefined;
      if (json.title === "BANNED") {
        const rawDetails = typeof json.details === "string" ? json.details : "";
        const isoMatch = rawDetails.match(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/);
        restrictedUntil = isoMatch?.[0];
      }
      return this.classifyError({
        code: json.title.trim(),
        httpStatus,
        details: typeof json.details === "string" ? json.details : undefined,
        info,
        minPrice,
        restrictedUntil,
      });
    }
    if (json.status === "error" && typeof json.message === "string") {
      return this.classifyError({ code: "UPSTREAM_ERROR", httpStatus, details: json.message });
    }
    return null;
  }

  private ensureSuccess(response: RawResponse): void {
    const jsonError = this.extractJsonError(response.json, response.status);
    if (jsonError) throw jsonError;
    const trimmed = response.text.trim();
    if (trimmed) {
      const textError = this.parseTextError(trimmed, response.status);
      if (textError) throw textError;
    }
    if (response.status < 200 || response.status >= 300) {
      throw this.classifyError({
        code: "",
        httpStatus: response.status,
        details: trimmed || undefined,
      });
    }
  }

  private async call(action: string, params: Record<string, string | number | undefined> = {}): Promise<RawResponse> {
    if (!this.apiKey) {
      throw new BeeSmsError({
        status: 503,
        code: "MISSING_API_KEY",
        message: "Bee-SMS API key is not configured",
        refundable: true,
      });
    }

    const url = new URL(`${this.baseUrl}${BEE_SMS_HANDLER_PATH}`);
    url.searchParams.set("api_key", this.apiKey);
    url.searchParams.set("action", action);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      const doFetch = this.fetchImpl ?? globalThis.fetch.bind(globalThis);
      response = await doFetch(url.toString(), {
        method: "GET",
        headers: { Accept: "application/json, text/plain;q=0.9" },
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (error) {
      const aborted = controller.signal.aborted;
      throw new BeeSmsError({
        status: 503,
        code: aborted ? "TIMEOUT" : "NETWORK_ERROR",
        message: aborted ? "Bee-SMS request timed out" : `Bee-SMS network request failed: ${this.sanitize(error instanceof Error ? error.message : "unknown")}`,
        refundable: false,
      });
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 300 && response.status < 400) {
      throw new BeeSmsError({
        status: 502,
        code: "UNEXPECTED_REDIRECT",
        message: "Bee-SMS returned an unexpected redirect",
        refundable: false,
      });
    }

    const text = await response.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: response.status, text, json };
  }

  async getBalance(): Promise<number> {
    const response = await this.call("getBalance");
    this.ensureSuccess(response);
    const trimmed = response.text.trim();
    const raw = trimmed.startsWith("ACCESS_BALANCE:") ? trimmed.slice("ACCESS_BALANCE:".length).trim() : trimmed;
    const value = toFiniteNumber(raw);
    if (value === undefined || value < 0) {
      throw new BeeSmsError({
        status: 502,
        code: "UNEXPECTED_RESPONSE",
        message: "Bee-SMS balance response format is invalid",
        refundable: false,
      });
    }
    return value;
  }

  async getCountries(): Promise<BeeCountry[]> {
    const response = await this.call("getCountries");
    this.ensureSuccess(response);
    if (!isRecord(response.json)) {
      throw new BeeSmsError({
        status: 502,
        code: "UNEXPECTED_RESPONSE",
        message: "Bee-SMS countries response format is invalid",
        refundable: false,
      });
    }
    const countries: BeeCountry[] = [];
    for (const value of Object.values(response.json)) {
      if (!isRecord(value)) continue;
      const id = toFiniteNumber(value.id);
      if (id === undefined || !Number.isInteger(id)) continue;
      countries.push({
        id,
        nameZh: typeof value.chn === "string" && value.chn.trim() ? value.chn.trim() : undefined,
        nameEn: typeof value.eng === "string" && value.eng.trim() ? value.eng.trim() : undefined,
        nameRu: typeof value.rus === "string" && value.rus.trim() ? value.rus.trim() : undefined,
      });
    }
    return countries.sort((a, b) => a.id - b.id);
  }

  async getServicesList(): Promise<BeeServiceItem[]> {
    const response = await this.call("getServicesList");
    this.ensureSuccess(response);
    const list = Array.isArray(response.json)
      ? response.json
      : isRecord(response.json) && Array.isArray(response.json.services)
        ? response.json.services
        : null;
    if (!list) {
      throw new BeeSmsError({
        status: 502,
        code: "UNEXPECTED_RESPONSE",
        message: "Bee-SMS services response format is invalid",
        refundable: false,
      });
    }
    const result: BeeServiceItem[] = [];
    for (const item of list) {
      if (!isRecord(item)) continue;
      const code = asNonEmptyString(item.code)?.toLowerCase();
      const name = asNonEmptyString(item.name);
      if (code) result.push({ code, name: name || code });
    }
    return result;
  }

  /** Prices are in USD (after account discount) on the handler_api.php endpoint, not cents. */
  async getPrices(query: { country?: number; service?: string } = {}): Promise<BeePriceOffer[]> {
    const response = await this.call("getPrices", {
      country: query.country,
      service: query.service?.trim().toLowerCase() || undefined,
    });
    this.ensureSuccess(response);
    if (!isRecord(response.json)) {
      throw new BeeSmsError({
        status: 502,
        code: "UNEXPECTED_RESPONSE",
        message: "Bee-SMS prices response format is invalid",
        refundable: false,
      });
    }
    const offers: BeePriceOffer[] = [];
    for (const [countryKey, serviceMap] of Object.entries(response.json)) {
      if (!isRecord(serviceMap)) continue;
      const country = Number(countryKey);
      if (!Number.isInteger(country)) continue;
      for (const [serviceKey, rawValue] of Object.entries(serviceMap)) {
        if (!isRecord(rawValue)) continue;
        const priceUsd = toFiniteNumber(rawValue.cost ?? rawValue.price);
        if (priceUsd === undefined || priceUsd < 0) continue;
        const count = toFiniteNumber(rawValue.count) ?? 0;
        const physicalCount = toFiniteNumber(rawValue.physicalCount) ?? count;
        offers.push({
          country,
          service: serviceKey.toLowerCase(),
          priceUsd,
          count,
          physicalCount,
        });
      }
    }
    return offers.sort((a, b) => a.priceUsd - b.priceUsd || a.country - b.country);
  }

  /**
   * Buys one OTP number via getNumberV2.
   * Note: Bee-SMS returns HTTP 200 with `{ title: "NO_NUMBERS" }` when out of stock — handled by ensureSuccess.
   */
  async buyActivation(input: BeeBuyInput): Promise<BeeActivation> {
    const service = String(input.service || "").trim().toLowerCase();
    if (!service) {
      throw new BeeSmsError({
        status: 400,
        code: "BAD_SERVICE",
        message: "Bee-SMS service code is required",
        refundable: true,
      });
    }
    if (!Number.isInteger(input.country) || input.country < 0 || input.country > 999) {
      throw new BeeSmsError({
        status: 400,
        code: "INVALID_COUNTRY",
        message: "Bee-SMS country must be an SMS-Activate numeric country id",
        refundable: true,
      });
    }
    if (input.maxPriceUsd !== undefined && (!Number.isFinite(input.maxPriceUsd) || input.maxPriceUsd <= 0)) {
      throw new BeeSmsError({
        status: 400,
        code: "WRONG_MAX_PRICE",
        message: "Bee-SMS maxPriceUsd must be a positive USD amount",
        refundable: true,
      });
    }

    const response = await this.call("getNumberV2", {
      service,
      country: input.country,
      maxPrice: input.maxPriceUsd,
      ref: this.referId,
    });
    this.ensureSuccess(response);
    const json = response.json;
    if (!isRecord(json)) {
      throw new BeeSmsError({
        status: 502,
        code: "UNEXPECTED_RESPONSE",
        message: "Bee-SMS purchase response is not a JSON object",
        refundable: false,
      });
    }
    const id = asNonEmptyString(json.activationId);
    const phone = asNonEmptyString(json.phoneNumber);
    const priceUsd = toFiniteNumber(json.activationCost);
    if (!id || !phone || priceUsd === undefined || priceUsd < 0) {
      // Unknown purchase outcome: do not auto-refund without manual verification.
      throw new BeeSmsError({
        status: 502,
        code: "UNEXPECTED_RESPONSE",
        message: "Bee-SMS purchase response is missing activation fields",
        refundable: false,
      });
    }

    const countryCode = toFiniteNumber(json.countryCode);
    const countryPhoneCode = toFiniteNumber(json.countryPhoneCode);
    const canGetAnotherSms = typeof json.canGetAnotherSms === "boolean" ? json.canGetAnotherSms : undefined;
    const operator = typeof json.activationOperator === "string" && json.activationOperator.trim()
      ? json.activationOperator.trim()
      : undefined;
    const activationTime = typeof json.activationTime === "string" && json.activationTime.trim()
      ? json.activationTime.trim()
      : undefined;
    const activationEndTime = typeof json.activationEndTime === "string" && json.activationEndTime.trim()
      ? json.activationEndTime.trim()
      : undefined;

    return {
      id,
      phone,
      priceUsd,
      currency: toFiniteNumber(json.currency) ?? 840,
      countryCode: countryCode !== undefined && Number.isInteger(countryCode) ? countryCode : input.country,
      countryPhoneCode,
      operator,
      canGetAnotherSms,
      activationTime,
      activationEndTime,
    };
  }

  /** Text status endpoint: distinguishes waiting / code received / cancelled unambiguously. */
  async getStatus(id: string): Promise<BeeStatusText> {
    const response = await this.call("getStatus", { id });
    this.ensureSuccess(response);
    const text = response.text.trim();
    if (text === "STATUS_WAIT_CODE") return { state: "waiting", code: null };
    if (text.startsWith("STATUS_OK:")) {
      return { state: "ok", code: text.slice("STATUS_OK:".length).trim() || null };
    }
    if (text === "STATUS_CANCEL") return { state: "cancel", code: null };
    throw new BeeSmsError({
      status: 502,
      code: "UNEXPECTED_RESPONSE",
      message: `Unexpected Bee-SMS status text: ${this.sanitize(text, 80)}`,
      refundable: false,
    });
  }

  /** JSON status endpoint: returns full SMS text alongside the parsed code. */
  async getStatusV2(id: string): Promise<BeeStatusV2> {
    const response = await this.call("getStatusV2", { id });
    this.ensureSuccess(response);
    if (!isRecord(response.json)) {
      throw new BeeSmsError({
        status: 502,
        code: "UNEXPECTED_RESPONSE",
        message: "Bee-SMS getStatusV2 response format is invalid",
        refundable: false,
      });
    }
    const rawSms = response.json.sms;
    return {
      verificationType: toFiniteNumber(response.json.verificationType) ?? 0,
      sms: isRecord(rawSms)
        ? {
            code: toNullableString(rawSms.code),
            text: toNullableString(rawSms.text),
            dateTime: toNullableString(rawSms.dateTime),
          }
        : null,
    };
  }

  /**
   * Status 6 completes, status 8 cancels idempotently.
   * Statuses 1 and 3 are accepted by Bee-SMS but are documented no-ops (do NOT trigger resend).
   */
  async setStatus(id: string, status: BeeSetStatusCode): Promise<string> {
    const response = await this.call("setStatus", { id, status });
    this.ensureSuccess(response);
    const text = response.text.trim();
    if (!text.startsWith("ACCESS_")) {
      throw new BeeSmsError({
        status: 502,
        code: "UNEXPECTED_RESPONSE",
        message: `Unexpected Bee-SMS setStatus response: ${this.sanitize(text, 80)}`,
        refundable: false,
      });
    }
    return text;
  }

  async finishActivation(id: string): Promise<void> {
    await this.setStatus(id, 6);
  }

  async cancelActivation(id: string): Promise<void> {
    await this.setStatus(id, 8);
  }

  async getActiveActivations(query: { start?: number; limit?: number } = {}): Promise<BeeActiveActivation[]> {
    const limit = query.limit === undefined ? undefined : Math.min(Math.max(Math.trunc(query.limit), 1), 100);
    const start = query.start === undefined ? undefined : Math.max(Math.trunc(query.start), 0);
    const response = await this.call("getActiveActivations", { start, limit });
    this.ensureSuccess(response);
    const list = Array.isArray(response.json)
      ? response.json
      : isRecord(response.json) && Array.isArray(response.json.data)
        ? response.json.data
        : null;
    if (!list) {
      throw new BeeSmsError({
        status: 502,
        code: "UNEXPECTED_RESPONSE",
        message: "Bee-SMS active activations response format is invalid",
        refundable: false,
      });
    }
    const result: BeeActiveActivation[] = [];
    for (const item of list) {
      if (!isRecord(item)) continue;
      const id = asNonEmptyString(item.activationId);
      if (!id) continue;
      const countryCode = toFiniteNumber(item.countryCode);
      result.push({
        id,
        serviceCode: String(item.serviceCode || "").toLowerCase(),
        phone: asNonEmptyString(item.phoneNumber) || "",
        priceUsd: toFiniteNumber(item.activationCost) ?? 0,
        status: String(item.activationStatus || ""),
        smsCode: toNullableString(item.smsCode),
        smsText: toNullableString(item.smsText),
        activationTime: typeof item.activationTime === "string" ? item.activationTime : undefined,
        countryCode,
        canGetAnotherSms: item.canGetAnotherSms === true || item.canGetAnotherSms === "true",
      });
    }
    return result;
  }
}
