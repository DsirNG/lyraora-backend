import { HeroSmsError, type BuyActivationInput, type HeroSmsActivation, type LegacyStatus } from "@dinqor/herosms-client";
import {
  SMS_RENT_DURATIONS,
  SMS_VERIFICATION_TYPES,
  type SmsActivationPatch,
  type SmsActivationRecord,
  type SmsProviderPort,
  type SmsRepository,
  type SmsVerificationType,
} from "../interfaces/sms.js";
import { SmsError } from "./sms-error.js";

const SERVICE_CODE = /^[a-zA-Z]{2,4}$/;
const OPERATOR_CSV = /^[a-zA-Z0-9!_]{2,}(,[a-zA-Z0-9!_]{2,}){0,19}$/;
const PHONE_EXCEPTION = /^[0-9]{4,7}(,[0-9]{4,7}){0,19}$/;
const FINAL_STATUSES = new Set([6, 8, 10]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapProviderError(error: HeroSmsError): SmsError {
  switch (error.code) {
    case "NO_NUMBERS":
      return new SmsError(404, "暂无可用号码");
    case "BAD_KEY":
    case "NO_KEY":
    case "MISSING_API_KEY":
      return new SmsError(503, "短信接码服务尚未配置");
    case "BANNED":
      return new SmsError(403, "接码账号已被供应商限制");
    case "EARLY_CANCEL_DENIED":
      return new SmsError(409, "接码已收到验证码，无法取消");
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

function parseVerificationType(value: unknown): SmsVerificationType | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !(SMS_VERIFICATION_TYPES as readonly string[]).includes(value)) {
    throw new SmsError(400, "接码参数不正确");
  }
  return value as SmsVerificationType;
}

function parseBuyInput(input: unknown): BuyActivationInput {
  if (!isRecord(input)) throw new SmsError(400, "接码参数不正确");
  const service = typeof input.service === "string" ? input.service.trim() : "";
  if (!SERVICE_CODE.test(service)) throw new SmsError(400, "接码参数不正确");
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
  const phoneException = input.phoneException === undefined || input.phoneException === "" ? undefined : input.phoneException;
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
  const duration = input.duration;
  if (
    duration !== undefined &&
    (typeof duration !== "number" || !(SMS_RENT_DURATIONS as readonly number[]).includes(duration))
  ) {
    throw new SmsError(400, "接码参数不正确");
  }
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

function recordFromActivation(
  userId: number,
  activation: HeroSmsActivation,
  input: BuyActivationInput,
  now: string,
): SmsActivationRecord {
  const otp = activation.otpLast ?? null;
  return {
    id: String(activation.id),
    userId,
    service: activation.service || input.service,
    country: Number(activation.country ?? input.country),
    phone: activation.phone ?? "",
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

export class SmsService {
  private readonly repo: SmsRepository;
  private readonly provider: SmsProviderPort;
  private readonly enabled: boolean;

  constructor(repo: SmsRepository, provider: SmsProviderPort, options: { enabled: boolean }) {
    this.repo = repo;
    this.provider = provider;
    this.enabled = options.enabled;
  }

  config() {
    return {
      enabled: this.enabled,
      verificationTypes: [...SMS_VERIFICATION_TYPES],
      durations: [...SMS_RENT_DURATIONS],
      currency: 840,
    };
  }

  private requireEnabled(): void {
    if (!this.enabled) throw new SmsError(503, "短信接码服务未启用");
  }

  private async call<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof SmsError) throw error;
      if (error instanceof HeroSmsError) throw mapProviderError(error);
      console.error("sms.provider_failed", error instanceof Error ? error.message.slice(0, 200) : "unknown error");
      throw new SmsError(503, "短信接码服务暂不可用");
    }
  }

  private async requireOwned(userId: number, id: string): Promise<SmsActivationRecord> {
    const record = await this.repo.findById(id);
    if (!record || record.userId !== userId) throw new SmsError(404, "接码记录不存在");
    return record;
  }

  async balance(): Promise<number> {
    this.requireEnabled();
    return this.call(() => this.provider.getBalance());
  }

  async offers(verificationType: string | undefined, query: { services?: string[]; countries?: number[] }) {
    this.requireEnabled();
    const type = parseVerificationType(verificationType ?? "sms") ?? "sms";
    return this.call(() => this.provider.getOffers(type, query));
  }

  async buy(userId: number, input: unknown): Promise<SmsActivationRecord[]> {
    this.requireEnabled();
    const parsed = parseBuyInput(input);
    const activations = await this.call(() => this.provider.buyActivation(parsed));
    if (!Array.isArray(activations) || activations.length === 0) {
      throw new SmsError(503, "短信接码服务返回了无效响应");
    }
    const now = new Date().toISOString();
    const records: SmsActivationRecord[] = [];
    for (const activation of activations) {
      if (!activation || activation.id === undefined || activation.id === null) continue;
      const record = recordFromActivation(userId, activation, parsed, now);
      await this.repo.insert(record);
      records.push(record);
    }
    if (records.length === 0) throw new SmsError(503, "短信接码服务返回了无效响应");
    return records;
  }

  async list(userId: number, options: { status?: number; limit?: number } = {}): Promise<SmsActivationRecord[]> {
    return this.repo.findByUser(userId, options);
  }

  async get(userId: number, id: string, options: { refresh?: boolean } = {}): Promise<SmsActivationRecord> {
    this.requireEnabled();
    const record = await this.requireOwned(userId, id);
    if (options.refresh === false || FINAL_STATUSES.has(record.status)) return record;
    const status = await this.call(() => this.provider.getStatus(id));
    return this.applyStatus(record, status);
  }

  private async applyStatus(record: SmsActivationRecord, status: LegacyStatus): Promise<SmsActivationRecord> {
    const now = new Date().toISOString();
    const patch: SmsActivationPatch = { providerStatus: status.raw };
    if (status.state !== "unknown") {
      patch.status = status.status;
      if (status.state === "ok" && status.code) {
        patch.smsCode = status.code;
        patch.otpReceivedAt = record.otpReceivedAt ?? now;
      }
    }
    await this.repo.update(record.id, patch, now);
    return {
      ...record,
      providerStatus: status.raw,
      status: patch.status ?? record.status,
      smsCode: patch.smsCode ?? record.smsCode,
      otpReceivedAt: patch.otpReceivedAt ?? record.otpReceivedAt,
      updatedAt: now,
    };
  }

  async finish(userId: number, id: string): Promise<SmsActivationRecord> {
    this.requireEnabled();
    const record = await this.requireOwned(userId, id);
    await this.call(() => this.provider.finishActivation(id));
    const now = new Date().toISOString();
    await this.repo.update(id, { status: 6, providerStatus: "STATUS_OK" }, now);
    return { ...record, status: 6, providerStatus: "STATUS_OK", updatedAt: now };
  }

  async cancel(userId: number, id: string): Promise<SmsActivationRecord> {
    this.requireEnabled();
    const record = await this.requireOwned(userId, id);
    await this.call(() => this.provider.cancelActivation(id));
    const now = new Date().toISOString();
    await this.repo.update(id, { status: 8, providerStatus: "STATUS_CANCEL" }, now);
    return { ...record, status: 8, providerStatus: "STATUS_CANCEL", updatedAt: now };
  }

  async replace(userId: number, id: string): Promise<SmsActivationRecord> {
    this.requireEnabled();
    const record = await this.requireOwned(userId, id);
    const next = await this.call(() => this.provider.replaceActivation(id));
    const now = new Date().toISOString();
    if (!next) {
      const status = await this.call(() => this.provider.getStatus(id));
      return this.applyStatus(record, status);
    }
    const nextId = next.id === undefined || next.id === null ? id : String(next.id);
    const nextRecord: SmsActivationRecord = {
      ...record,
      id: nextId,
      phone: next.phone ?? record.phone,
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

  async reactivateOptions(userId: number, id: string) {
    this.requireEnabled();
    await this.requireOwned(userId, id);
    return this.call(() => this.provider.getReactivateOptions(id));
  }

  async reactivate(userId: number, id: string, input: unknown): Promise<SmsActivationRecord> {
    this.requireEnabled();
    const duration = isRecord(input) && input.duration !== undefined ? parseDuration(input.duration) : undefined;
    const record = await this.requireOwned(userId, id);
    await this.call(() => this.provider.reactivateActivation(id, duration));
    const status = await this.call(() => this.provider.getStatus(id));
    const now = new Date().toISOString();
    if (duration !== undefined) {
      await this.repo.update(id, { durationHours: duration, subtype: 2 }, now);
    }
    return this.applyStatus(
      { ...record, durationHours: duration ?? record.durationHours, subtype: duration !== undefined ? 2 : record.subtype },
      status,
    );
  }

  async prolongOptions(userId: number, id: string) {
    this.requireEnabled();
    await this.requireOwned(userId, id);
    return this.call(() => this.provider.getProlongOptions(id));
  }

  async prolong(userId: number, id: string, input: unknown): Promise<SmsActivationRecord> {
    this.requireEnabled();
    if (!isRecord(input)) throw new SmsError(400, "接码参数不正确");
    const duration = parseDuration(input.duration);
    const record = await this.requireOwned(userId, id);
    await this.call(() => this.provider.prolongActivation(id, duration));
    const now = new Date().toISOString();
    const durationHours = (record.durationHours ?? 0) + duration;
    await this.repo.update(id, { durationHours, subtype: 2 }, now);
    const status = await this.call(() => this.provider.getStatus(id));
    return this.applyStatus({ ...record, durationHours, subtype: 2 }, status);
  }

  async prolongHistory(userId: number, id: string) {
    this.requireEnabled();
    await this.requireOwned(userId, id);
    return this.call(() => this.provider.getProlongHistory(id));
  }

  async otps(userId: number, id: string, query: { page?: number; size?: number }) {
    this.requireEnabled();
    const record = await this.requireOwned(userId, id);
    const result = await this.call(() => this.provider.listOtps(id, query));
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
