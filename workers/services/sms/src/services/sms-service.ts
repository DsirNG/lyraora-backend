import {
  HeroSmsError,
  type BuyActivationInput,
  type HeroSmsActivation,
  type LegacyStatus,
} from "@dinqor/herosms-client";
import { BeeSmsError, BEE_CAPABILITIES } from "@dinqor/beesms-client";
import {
  isSmsServiceCode,
  SMS_PROVIDERS,
  SMS_RENT_DURATIONS,
  SMS_VERIFICATION_TYPES,
  type SmsBilling,
  type Charge,
  type SmsActivationPatch,
  type SmsActivationRecord,
  type SmsProviderName,
  type SmsProviderPort,
  type SmsRepository,
  type SmsVerificationType,
} from "../interfaces/sms.js";
import { SmsError } from "./sms-error.js";

const POINTS_PER_USD = 70;

// Convert decimal USD exactly, rounding up once per number to the ledger precision.
export function milliPoints(usd: number): number {
  const parts = String(usd).split(".");
  if (!Number.isFinite(usd) || usd <= 0 || usd > 100000 || parts[1]?.length > 9 || String(usd).includes("e")) {
    throw new SmsError(422, "接码价格无效");
  }
  const scale = 10n ** BigInt(parts[1]?.length ?? 0);
  return Number((BigInt(parts.join("")) * BigInt(POINTS_PER_USD * 1000) + scale - 1n) / scale);
}

/** Applies the configured markup percentage using integer milli-point arithmetic (no float drift). */
export function chargeMilliPoints(usd: number, markupPercent = 0): number {
  if (!Number.isInteger(markupPercent) || markupPercent < 0 || markupPercent > 500) {
    throw new SmsError(422, "接码价格无效");
  }
  const base = milliPoints(usd);
  return Math.ceil((base * (100 + markupPercent)) / 100);
}

const OPERATOR_CSV = /^[a-zA-Z0-9!_]{2,}(,[a-zA-Z0-9!_]{2,}){0,19}$/;
const PHONE_EXCEPTION = /^[0-9]{4,7}(,[0-9]{4,7}){0,19}$/;
const FINAL_STATUSES = new Set([6, 8, 10]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseProvider(value: unknown): SmsProviderName {
  if (value === undefined || value === null || value === "") return "herosms";
  if (typeof value === "string" && (SMS_PROVIDERS as readonly string[]).includes(value)) {
    return value as SmsProviderName;
  }
  throw new SmsError(400, "接码参数不正确");
}

function extractMinPriceUsd(message: string): number | null {
  if (!message) return null;
  const patterns = [
    /WRONG_MAX_PRICE\s*[:=]\s*\$?(\d+(?:\.\d+)?)/i,
    /(?:min(?:imum)?[_\s-]*price|price)[":\s=]+\$?(\d+(?:\.\d+)?)/i,
    /\$\s*(\d+(?:\.\d+)?)/,
  ];
  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (!match) continue;
    const value = Number(match[1]);
    if (Number.isFinite(value) && value > 0 && value < 10000) return value;
  }
  return null;
}

function formatPointsDisplay(points: number): string {
  if (Number.isInteger(points)) return String(points);
  return points.toFixed(3).replace(/\.?0+$/, "");
}

function wrongMaxPriceError(message: string, markupPercent = 0): SmsError {
  const minPriceUsd = extractMinPriceUsd(message);
  if (minPriceUsd !== null) {
    try {
      const minPricePoints = chargeMilliPoints(minPriceUsd, markupPercent) / 1000;
      return new SmsError(
        422,
        `当前号码最低价已涨至 ${formatPointsDisplay(minPricePoints)} 积分，请重新查询报价`,
        { code: "WRONG_MAX_PRICE", minPriceUsd, minPricePoints },
      );
    } catch {
      // Fall through to generic price-increase message if upstream number is out of billing bounds.
    }
  }
  return new SmsError(422, "当前号码价格已上涨，请重新查询报价", { code: "WRONG_MAX_PRICE" });
}

function mapProviderError(error: HeroSmsError, markupPercent = 0): SmsError {
  console.warn("sms.upstream.error", {
    provider: "herosms",
    status: error.status,
    code: error.code,
    message: error.message.slice(0, 300),
  });
  switch (error.code) {
    case "NO_NUMBERS":
      return new SmsError(404, "暂无可用号码");
    case "NO_BALANCE":
    case "NO_MONEY":
      return new SmsError(402, "短信接码服务余额不足");
    case "WRONG_MAX_PRICE":
      return wrongMaxPriceError(error.message, markupPercent);
    case "BAD_KEY":
    case "NO_KEY":
    case "MISSING_API_KEY":
      return new SmsError(503, "短信接码服务尚未配置");
    case "BANNED":
      return new SmsError(403, "接码账号已被供应商限制");
    case "EARLY_CANCEL_DENIED":
      return new SmsError(409, "取号满 2 分钟后才可取消");
    case "NO_ACTIVATION":
    case "WRONG_ACTIVATION_ID":
      return new SmsError(404, "接码记录不存在");
    default:
      break;
  }
  if (error.status === 402) return new SmsError(402, "短信接码服务余额不足");
  if (error.status === 429) return new SmsError(429, "接码请求过于频繁，请稍后再试");
  if (error.status === 400 || error.status === 422) return new SmsError(422, "接码参数不正确");
  return new SmsError(503, "短信接码服务暂不可用");
}

function mapBeeError(error: BeeSmsError, markupPercent = 0): SmsError {
  console.warn("sms.upstream.error", {
    provider: "bee",
    status: error.status,
    code: error.code,
    message: error.message.slice(0, 300),
  });
  switch (error.code) {
    case "NO_NUMBERS":
      return new SmsError(404, "暂无可用号码");
    case "BAD_KEY":
    case "MISSING_API_KEY":
      return new SmsError(503, "短信接码服务尚未配置");
    case "BANNED":
      return new SmsError(403, "接码账号已被供应商限制");
    case "NO_BALANCE":
      return new SmsError(402, "短信接码服务余额不足");
    case "CHANNELS_LIMIT":
    case "RATE_LIMITED":
      return new SmsError(429, "接码请求过于频繁，请稍后再试");
    case "NO_ACTIVATION":
      return new SmsError(404, "接码记录不存在");
    case "WRONG_MAX_PRICE":
      return wrongMaxPriceError(error.message, markupPercent);
    case "BAD_SERVICE":
      return new SmsError(422, "Bee-SMS 不支持该服务，请刷新服务列表后重新选择");
    case "UNPROCESSABLE_ENTITY":
    case "INVALID_COUNTRY":
      return new SmsError(422, "接码参数不正确");
    default:
      return new SmsError(503, "短信接码服务暂不可用");
  }
}

function mapAnyProviderError(error: unknown, markupPercent = 0): SmsError {
  if (error instanceof SmsError) return error;
  if (error instanceof HeroSmsError) return mapProviderError(error, markupPercent);
  if (error instanceof BeeSmsError) return mapBeeError(error, markupPercent);
  return new SmsError(503, "短信接码服务暂不可用");
}

function parseVerificationType(value: unknown): SmsVerificationType | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !(SMS_VERIFICATION_TYPES as readonly string[]).includes(value)) {
    throw new SmsError(400, "接码参数不正确");
  }
  return value as SmsVerificationType;
}

function parseBuyInput(input: unknown, provider: SmsProviderName): BuyActivationInput {
  if (!isRecord(input)) throw new SmsError(400, "接码参数不正确");
  const service = typeof input.service === "string" ? input.service.trim() : "";
  if (!isSmsServiceCode(provider, service)) throw new SmsError(400, "接码参数不正确");
  const country = input.country;
  if (typeof country !== "number" || !Number.isInteger(country) || country < 0 || country > 999) {
    throw new SmsError(400, "接码参数不正确");
  }
  const amount = input.amount === undefined ? 1 : input.amount;
  if (typeof amount !== "number" || !Number.isInteger(amount) || amount < 1 || amount > 10) {
    throw new SmsError(400, "接码参数不正确");
  }
  const operator = input.operator === undefined || input.operator === "" ? undefined : input.operator;
  if (operator !== undefined && (typeof operator !== "string" || !OPERATOR_CSV.test(operator))) {
    throw new SmsError(400, "接码参数不正确");
  }
  const phoneException =
    input.phoneException === undefined || input.phoneException === "" ? undefined : input.phoneException;
  if (phoneException !== undefined && (typeof phoneException !== "string" || !PHONE_EXCEPTION.test(phoneException))) {
    throw new SmsError(400, "接码参数不正确");
  }
  const maxPrice = input.maxPrice;
  if (maxPrice !== undefined && (typeof maxPrice !== "number" || !Number.isFinite(maxPrice) || maxPrice < 0.0067)) {
    throw new SmsError(400, "接码参数不正确");
  }
  const fixedPrice = input.fixedPrice;
  if (fixedPrice !== undefined && typeof fixedPrice !== "boolean") {
    throw new SmsError(400, "接码参数不正确");
  }
  const duration = input.duration !== undefined ? parseDuration(input.duration) : undefined;
  const verificationType = parseVerificationType(input.verificationType);
  return {
    service: service.toLowerCase(),
    country,
    amount,
    ...(operator !== undefined ? { operator } : {}),
    ...(phoneException !== undefined ? { phoneException } : {}),
    ...(maxPrice !== undefined ? { maxPrice } : {}),
    ...(fixedPrice !== undefined ? { fixedPrice } : {}),
    ...(duration !== undefined ? { duration } : {}),
    ...(verificationType !== undefined ? { verificationType } : {}),
  };
}

function parseDuration(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 4320) {
    throw new SmsError(400, "接码参数不正确");
  }
  return value;
}

function normalizePhone(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  if (typeof raw === "number") return Number.isFinite(raw) ? String(Math.trunc(raw)) : "";
  return String(raw).trim().replace(/\.0+$/, "");
}

function recordFromActivation(
  userId: number,
  activation: HeroSmsActivation,
  input: BuyActivationInput,
  now: string,
  provider: SmsProviderName,
): SmsActivationRecord {
  const otp = activation.otpLast ?? null;
  return {
    id: String(activation.id),
    userId,
    provider,
    service: activation.service || input.service,
    country: Number(activation.country ?? input.country),
    phone: normalizePhone(activation.phone),
    operator: activation.operator ?? input.operator ?? "",
    price: Number(activation.price ?? 0),
    currency: Number(activation.currency ?? 840),
    verificationType: activation.verificationType ?? input.verificationType ?? "sms",
    subtype: Number(activation.subtype ?? (input.duration ? 2 : 1)),
    durationHours: input.duration ?? null,
    status: Number(activation.status ?? 4),
    providerStatus: "",
    smsCode: otp?.smsCode ?? "",
    smsText: otp?.smsText ?? "",
    otpReceivedAt: otp ? now : null,
    canGetAnotherSms: Boolean(activation.canGetAnotherSms),
    activationTime: activation.createdAt ?? null,
    expiresAt: activation.expiredAt ?? null,
    createdAt: now,
    updatedAt: now,
  };
}

export interface SmsServiceOptions {
  enabled: boolean;
  billing: SmsBilling;
  providers?: Partial<Record<SmsProviderName, SmsProviderPort>>;
  providerEnabled?: Partial<Record<SmsProviderName, boolean>>;
  markupPercent?: number;
}

export class SmsService {
  private readonly repo: SmsRepository;
  private readonly provider: SmsProviderPort;
  private readonly providers: Partial<Record<SmsProviderName, SmsProviderPort>>;
  private readonly enabled: boolean;
  private readonly providerEnabledMap: Partial<Record<SmsProviderName, boolean>>;
  private readonly markupPercent: number;

  private readonly billing: SmsBilling;

  constructor(repo: SmsRepository, provider: SmsProviderPort, options: SmsServiceOptions) {
    this.billing = options.billing;
    this.repo = repo;
    this.provider = provider;
    this.providers = { herosms: provider, ...options.providers };
    this.enabled = options.enabled;
    this.providerEnabledMap = options.providerEnabled ?? {};
    this.markupPercent = options.markupPercent ?? 0;
  }

  private isProviderEnabled(name: SmsProviderName): boolean {
    if (Object.prototype.hasOwnProperty.call(this.providerEnabledMap, name)) {
      return Boolean(this.providerEnabledMap[name]);
    }
    return name === "herosms" ? this.enabled : false;
  }

  private providerFor(name: SmsProviderName): SmsProviderPort {
    const port = this.providers[name];
    if (!port) throw new SmsError(503, name === "bee" ? "Bee 线路未启用" : "短信接码服务未启用");
    return port;
  }

  private requireProviderEnabled(name: SmsProviderName): void {
    if (!this.isProviderEnabled(name)) {
      throw new SmsError(503, name === "bee" ? "Bee 线路未启用" : "短信接码服务未启用");
    }
  }

  config() {
    return {
      enabled: this.isProviderEnabled("herosms") || this.isProviderEnabled("bee"),
      pointsPerUsd: POINTS_PER_USD,
      markupPercent: this.markupPercent,
      verificationTypes: [...SMS_VERIFICATION_TYPES],
      durations: [...SMS_RENT_DURATIONS],
      currency: 840,
      providers: [
        {
          id: "herosms",
          enabled: this.isProviderEnabled("herosms"),
          verificationTypes: [...SMS_VERIFICATION_TYPES],
          capabilities: {
            replace: true,
            prolong: true,
            reactivate: true,
            voice: true,
            multiSms: true,
            cancelAfterCode: false,
          },
        },
        {
          id: "bee",
          enabled: this.isProviderEnabled("bee"),
          verificationTypes: [...BEE_CAPABILITIES.verificationTypes],
          capabilities: {
            replace: BEE_CAPABILITIES.replace,
            prolong: BEE_CAPABILITIES.prolong,
            reactivate: BEE_CAPABILITIES.reactivate,
            voice: false,
            multiSms: BEE_CAPABILITIES.requestAnotherSms,
            cancelAfterCode: BEE_CAPABILITIES.cancelAfterCode,
          },
        },
      ],
    };
  }

  private async call<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof SmsError) throw error;
      if (error instanceof HeroSmsError || error instanceof BeeSmsError) throw mapAnyProviderError(error);
      console.error("sms.provider_failed", error instanceof Error ? error.message.slice(0, 200) : "unknown error");
      throw new SmsError(503, "短信接码服务暂不可用");
    }
  }

  private async requireOwned(userId: number, id: string): Promise<SmsActivationRecord> {
    const record = await this.repo.findById(id);
    if (!record || record.userId !== userId) throw new SmsError(404, "接码记录不存在");
    return record;
  }

  async balance(providerName: SmsProviderName = "herosms"): Promise<number> {
    this.requireProviderEnabled(providerName);
    return this.call(() => this.providerFor(providerName).getBalance());
  }

  async offers(
    verificationType: string | undefined,
    query: { services?: string[]; countries?: number[] },
    providerName: SmsProviderName = "herosms",
  ) {
    this.requireProviderEnabled(providerName);
    const type = parseVerificationType(verificationType ?? "sms") ?? "sms";
    if (providerName === "bee" && type !== "sms") return { data: [] };
    return this.call(() => this.providerFor(providerName).getOffers(type, query));
  }

  async services(providerName: SmsProviderName) {
    this.requireProviderEnabled(providerName);
    const rows = await this.call(() => this.providerFor(providerName).listServices());
    const names = new Map<string, string>();
    for (const row of rows) {
      const code = row.code.trim().toLowerCase();
      if (isSmsServiceCode(providerName, code) && row.name.trim()) names.set(code, row.name.trim());
    }
    return { data: Array.from(names, ([code, name]) => ({ code, name })) };
  }

  async countries(providerName: SmsProviderName = "herosms") {
    this.requireProviderEnabled(providerName);
    const port = this.providerFor(providerName);
    const data = port.listCountries ? await this.call(() => port.listCountries!()) : [];
    return { data };
  }

  async testProvider(providerName: SmsProviderName) {
    try {
      const balanceUsd = await this.providerFor(providerName).getBalance();
      return { provider: providerName, ok: true, balanceUsd };
    } catch (error) {
      const mapped = mapAnyProviderError(error);
      return {
        provider: providerName,
        ok: false,
        status: mapped.status,
        message: mapped.message,
      };
    }
  }

  private async order(user: number, input: unknown, params: unknown, operation: string, amount: number) {
    const requestId = isRecord(input) ? input.requestId : null;
    if (typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{8,96}$/.test(requestId)) {
      throw new SmsError(400, "请提供唯一请求编号 requestId");
    }
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(params)));
    await this.billing.flush(user);
    return this.billing.open(user, requestId, Array.from(new Uint8Array(bytes)).join("-"), operation, amount);
  }

  private async paid<T>(user: number, charge: Charge, action: () => Promise<T>): Promise<T> {
    await this.billing.claim(user, charge);
    try {
      return await action();
    } catch (error) {
      // Only definite upstream refusals release funds; timeouts and SERVER_ERROR may have placed an order.
      const refundable =
        error instanceof SmsError ||
        (error instanceof HeroSmsError && error.status >= 400 && error.status < 500 && error.status !== 408) ||
        (error instanceof BeeSmsError && error.refundable);
      if (refundable) {
        await this.billing.close(user, charge, true);
        throw error instanceof HeroSmsError || error instanceof BeeSmsError
          ? mapAnyProviderError(error, this.markupPercent)
          : error;
      }
      throw new SmsError(503, "上游结果待核对，请勿重复下单");
    }
  }

  async buy(userId: number, input: unknown): Promise<SmsActivationRecord[]> {
    const providerName = parseProvider(isRecord(input) ? input.provider : undefined);
    this.requireProviderEnabled(providerName);
    const parsed = parseBuyInput(input, providerName);
    if (providerName === "bee") {
      if (parsed.duration !== undefined) throw new SmsError(422, "该线路暂不支持租号，请选择普通接码");
      if (parsed.verificationType && parsed.verificationType !== "sms") {
        throw new SmsError(422, "该线路仅支持短信验证码");
      }
      if (parsed.operator || parsed.phoneException) {
        throw new SmsError(422, "该线路不支持指定运营商或号段");
      }
    }
    if (!parsed.maxPrice) throw new SmsError(400, "请提供单号美元价格上限 maxPrice");
    const port = this.providerFor(providerName);
    const count = parsed.amount ?? 1;
    const charge = await this.order(
      userId,
      input,
      ["buy", providerName, this.markupPercent, parsed],
      `buy:${providerName}:${parsed.service}:${parsed.country}:${count}`,
      chargeMilliPoints(parsed.maxPrice, this.markupPercent) * count,
    );
    if (charge.state === "DONE") return this.repo.purchased(charge.key, userId);
    const activations = await this.paid(userId, charge, () => port.buyActivation(parsed));
    const now = new Date().toISOString();
    if (!activations.length || activations.length > count) throw new SmsError(503, "订单数量待核对");
    const records = activations.map((activation) => {
      if (
        !activation ||
        activation.id == null ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(String(activation.id)) ||
        (activation.currency ?? 840) !== 840 ||
        !(activation.price > 0 && activation.price <= parsed.maxPrice!)
      ) {
        throw new SmsError(503, "上游订单价格或币种待核对");
      }
      return {
        ...recordFromActivation(userId, activation, parsed, now, providerName),
        costMilli: chargeMilliPoints(activation.price, this.markupPercent),
      };
    });
    const total = records.reduce((sum, record) => sum + record.costMilli, 0);
    try {
      await this.repo.completePurchase(records, charge.key, charge.amount - total);
    } catch {
      // If the commit acknowledgement was lost, return the already persisted order.
      const stored = await this.repo.purchased(charge.key, userId);
      if (stored.length === records.length) return stored;
      const duplicates = await Promise.all(records.map((record) => this.repo.findById(record.id)));
      if (!duplicates.some(Boolean) && new Set(records.map((record) => record.id)).size === records.length) {
        const canceled = await Promise.allSettled(records.map((record) => port.cancelActivation(record.id)));
        if (canceled.every((result) => result.status === "fulfilled")) await this.billing.close(userId, charge, true);
      }
      throw new SmsError(503, "订单保存异常，请核对账单");
    }
    await this.billing.flush(userId);
    return records;
  }

  async list(
    userId: number,
    options: { status?: number; limit?: number; provider?: SmsProviderName } = {},
  ): Promise<SmsActivationRecord[]> {
    await this.billing.flush(userId);
    return this.repo.findByUser(userId, options);
  }

  async get(userId: number, id: string, options: { refresh?: boolean } = {}): Promise<SmsActivationRecord> {
    const record = await this.requireOwned(userId, id);
    await this.billing.flush(userId);
    if (options.refresh === false || FINAL_STATUSES.has(record.status)) return record;
    const status = await this.call(() => this.providerFor(record.provider).getStatus(id));
    return this.applyStatus(record, status);
  }

  private async applyStatus(
    record: SmsActivationRecord,
    status: LegacyStatus & { text?: string },
  ): Promise<SmsActivationRecord> {
    const now = new Date().toISOString();
    const patch: SmsActivationPatch = { providerStatus: status.raw };
    if (status.state !== "unknown") {
      patch.status = status.status;
      if (status.state === "ok" && status.code) {
        patch.smsCode = status.code;
        patch.otpReceivedAt = record.otpReceivedAt ?? now;
        if (status.text) patch.smsText = status.text;
      }
    }
    await this.repo.update(record.id, patch, now);
    if (patch.status === 8) await this.billing.flush(record.userId);
    return {
      ...record,
      providerStatus: status.raw,
      status: patch.status ?? record.status,
      smsCode: patch.smsCode ?? record.smsCode,
      smsText: patch.smsText ?? record.smsText,
      otpReceivedAt: patch.otpReceivedAt ?? record.otpReceivedAt,
      updatedAt: now,
    };
  }

  async finish(userId: number, id: string): Promise<SmsActivationRecord> {
    const record = await this.requireOwned(userId, id);
    if (record.status === 8) throw new SmsError(409, "订单已取消");
    if (!record.otpReceivedAt && !record.smsCode) throw new SmsError(409, "尚未收到验证码，请取消订单或等待到期");
    if (record.provider !== "bee" || record.status !== 6) {
      await this.call(() => this.providerFor(record.provider).finishActivation(id));
    }
    const now = new Date().toISOString();
    await this.repo.update(id, { status: 6, providerStatus: "STATUS_OK" }, now);
    return { ...record, status: 6, providerStatus: "STATUS_OK", updatedAt: now };
  }

  async requestAnotherSms(userId: number, id: string): Promise<SmsActivationRecord> {
    const record = await this.requireOwned(userId, id);
    this.requireProviderCapability(record, "multiSms");
    if (record.status === 8 || record.status === 10) throw new SmsError(409, "订单已结束，无法继续收码");
    if (record.expiresAt && Date.parse(record.expiresAt) <= Date.now()) {
      throw new SmsError(409, "订单已过期，请使用复用号码");
    }
    if (!record.otpReceivedAt && !record.smsCode) {
      throw new SmsError(409, "尚未收到首条验证码，请等待短信到达");
    }
    await this.call(() => this.providerFor(record.provider).requestAnotherSms(id));
    const now = new Date().toISOString();
    await this.repo.update(id, { status: 3, providerStatus: "STATUS_WAIT_RESEND" }, now);
    return { ...record, status: 3, providerStatus: "STATUS_WAIT_RESEND", updatedAt: now };
  }

  async cancel(userId: number, id: string): Promise<SmsActivationRecord> {
    const record = await this.requireOwned(userId, id);
    if (record.status === 8) {
      await this.billing.flush(userId);
      return record;
    }
    if (FINAL_STATUSES.has(record.status) || record.otpReceivedAt || record.smsCode)
      throw new SmsError(409, "订单无法取消");
    if (record.provider === "bee" && Date.now() < Date.parse(record.createdAt) + 30_000)
      throw new SmsError(409, "Bee-SMS 取号满 30 秒后才可取消");
    await this.call(() => this.providerFor(record.provider).cancelActivation(id));
    const now = new Date().toISOString();
    await this.repo.update(id, { status: 8, providerStatus: "STATUS_CANCEL" }, now);
    await this.billing.flush(userId);
    return { ...record, status: 8, providerStatus: "STATUS_CANCEL", updatedAt: now };
  }

  private requireProviderCapability(
    record: SmsActivationRecord,
    capability: "replace" | "prolong" | "reactivate" | "multiSms",
  ): void {
    if (record.provider === "bee") {
      const messages = {
        replace: "该线路不支持换号，请取消后重新购买",
        prolong: "该线路不支持续租",
        reactivate: "该线路不支持复用号码",
        multiSms: "该线路不支持重发短信",
      } as const;
      throw new SmsError(422, messages[capability]);
    }
    this.requireProviderEnabled(record.provider);
  }

  async replace(userId: number, id: string): Promise<SmsActivationRecord> {
    const record = await this.requireOwned(userId, id);
    this.requireProviderCapability(record, "replace");
    if (FINAL_STATUSES.has(record.status) || record.otpReceivedAt) throw new SmsError(409, "订单无法换号");
    const port = this.providerFor(record.provider);
    const next = await this.call(() => port.replaceActivation(id));
    const now = new Date().toISOString();
    if (!next) {
      const status = await this.call(() => port.getStatus(id));
      return this.applyStatus(record, status);
    }
    const nextId = next.id === undefined || next.id === null ? id : String(next.id);
    const nextRecord: SmsActivationRecord = {
      ...record,
      id: nextId,
      phone: next.phone !== undefined && next.phone !== null ? normalizePhone(next.phone) : record.phone,
      price: Number(next.price ?? record.price),
      status: Number(next.status ?? 4),
      providerStatus: "",
      smsCode: next.otpLast?.smsCode ?? "",
      smsText: next.otpLast?.smsText ?? "",
      otpReceivedAt: next.otpLast ? now : null,
      activationTime: next.createdAt ?? record.activationTime,
      expiresAt: next.expiredAt ?? record.expiresAt,
      updatedAt: now,
    };
    if (nextId !== id) {
      await this.repo.replaceId(id, nextRecord);
    } else {
      await this.repo.update(
        id,
        {
          phone: nextRecord.phone,
          price: nextRecord.price,
          status: nextRecord.status,
          providerStatus: nextRecord.providerStatus,
          smsCode: nextRecord.smsCode,
          smsText: nextRecord.smsText,
          otpReceivedAt: nextRecord.otpReceivedAt,
          activationTime: nextRecord.activationTime,
          expiresAt: nextRecord.expiresAt,
        },
        now,
      );
    }
    return nextRecord;
  }

  private async extend(
    record: SmsActivationRecord,
    input: unknown,
    duration: number | undefined,
    kind: "reactivate" | "prolong",
  ) {
    const { id, userId: user } = record;
    const port = this.providerFor(record.provider);
    const options = await this.call(() =>
      kind === "reactivate" ? port.getReactivateOptions(id) : port.getProlongOptions(id),
    );
    const option =
      duration === undefined && options.length === 1
        ? options[0]
        : options.find((item) =>
            typeof item.duration === "number"
              ? item.duration === duration
              : item.duration.unit === "hour" && item.duration.value === duration,
          );
    if (!option) throw new SmsError(422, "未找到对应时长的报价");
    const charge = await this.order(
      user,
      input,
      [kind, id, duration, this.markupPercent],
      `${kind}:${id}`,
      chargeMilliPoints(option.price, this.markupPercent),
    );
    if (charge.state === "DONE") return false;
    await this.paid(user, charge, () =>
      kind === "reactivate"
        ? port.reactivateActivation(id, duration)
        : port.prolongActivation(id, duration!),
    );
    if (kind === "reactivate") await this.repo.restart(record, charge);
    else await this.billing.close(user, charge, false);
    return charge;
  }

  async reactivateOptions(userId: number, id: string) {
    const record = await this.requireOwned(userId, id);
    this.requireProviderCapability(record, "reactivate");
    return this.call(() => this.providerFor(record.provider).getReactivateOptions(id));
  }

  async reactivate(userId: number, id: string, input: unknown): Promise<SmsActivationRecord> {
    const duration = isRecord(input) && input.duration !== undefined ? parseDuration(input.duration) : undefined;
    const record = await this.requireOwned(userId, id);
    this.requireProviderCapability(record, "reactivate");
    if (!FINAL_STATUSES.has(record.status)) throw new SmsError(409, "订单尚未结束");
    const charge = await this.extend(record, input, duration, "reactivate");
    if (!charge) return record;
    const now = new Date().toISOString();
    const timing = {
      activationTime: now,
      expiresAt: null,
      durationHours: duration ?? null,
      subtype: duration !== undefined ? 2 : 1,
    };
    await this.repo.update(id, timing, now);
    const status = await this.call(() => this.providerFor(record.provider).getStatus(id));
    return this.applyStatus(
      {
        ...record,
        costMilli: charge.amount,
        smsCode: "",
        smsText: "",
        otpReceivedAt: null,
        status: 4,
        ...timing,
      },
      status,
    );
  }

  async prolongOptions(userId: number, id: string) {
    const record = await this.requireOwned(userId, id);
    this.requireProviderCapability(record, "prolong");
    return this.call(() => this.providerFor(record.provider).getProlongOptions(id));
  }

  async prolong(userId: number, id: string, input: unknown): Promise<SmsActivationRecord> {
    if (!isRecord(input)) throw new SmsError(400, "接码参数不正确");
    const duration = parseDuration(input.duration);
    const record = await this.requireOwned(userId, id);
    this.requireProviderCapability(record, "prolong");
    if (FINAL_STATUSES.has(record.status)) throw new SmsError(409, "订单已结束");
    if (!(await this.extend(record, input, duration, "prolong"))) return record;
    const now = new Date().toISOString();
    const durationHours = (record.durationHours ?? 0) + duration;
    const expiry = Date.parse(record.expiresAt ?? "");
    const expiresAt = Number.isFinite(expiry) ? new Date(expiry + duration * 3600000).toISOString() : null;
    await this.repo.update(id, { durationHours, subtype: 2, expiresAt }, now);
    const status = await this.call(() => this.providerFor(record.provider).getStatus(id));
    return this.applyStatus({ ...record, durationHours, subtype: 2, expiresAt }, status);
  }

  async prolongHistory(userId: number, id: string) {
    const record = await this.requireOwned(userId, id);
    this.requireProviderCapability(record, "prolong");
    return this.call(() => this.providerFor(record.provider).getProlongHistory(id));
  }

  async otps(userId: number, id: string, query: { page?: number; size?: number }) {
    const record = await this.requireOwned(userId, id);
    const result = await this.call(() => this.providerFor(record.provider).listOtps(id, query));
    const latest = result.data.find((item) => item.smsCode);
    if (latest?.smsCode && !record.smsCode) {
      const now = new Date().toISOString();
      await this.repo.update(
        id,
        { smsCode: latest.smsCode, smsText: latest.smsText ?? "", otpReceivedAt: latest.receivedAt ?? now },
        now,
      );
    }
    return result;
  }
}
