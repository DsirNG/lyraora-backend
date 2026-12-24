import { BeeSmsClient } from "@dinqor/beesms-client";
import type {
  BuyActivationInput,
  HeroSmsActivation,
  HeroSmsExtendOption,
  HeroSmsOffersQuery,
  HeroSmsOtp,
  LegacyStatus,
} from "@dinqor/herosms-client";
import type { SmsCountryOption, SmsProviderPort, SmsVerificationType } from "../interfaces/sms.js";
import { SmsError } from "../services/sms-error.js";

export const BEE_LOCAL_ID_PREFIX = "bee_";

export function toBeeUpstreamId(localId: string): string {
  return localId.startsWith(BEE_LOCAL_ID_PREFIX) ? localId.slice(BEE_LOCAL_ID_PREFIX.length) : localId;
}

export interface BeeSmsProviderEnvironment {
  BEE_SMS_API_KEY?: string;
  BEE_SMS_BASE_URL?: string;
}

const COUNTRY_CACHE_TTL_MS = 10 * 60 * 1000;
const countryCache = new Map<string, { at: number; items: SmsCountryOption[] }>();

/**
 * Bee-SMS OTP adapter over the SMS-Activate compatible endpoint.
 * One Bee order yields a single verification code; IDs are namespaced with `bee_` in the local ledger
 * so they can never collide with HeroSMS activation IDs.
 */
export class BeeSmsProviderMapper implements SmsProviderPort {
  private readonly apiKey: string;
  private readonly baseUrl?: string;
  private client: BeeSmsClient | null = null;

  constructor(env: BeeSmsProviderEnvironment) {
    this.apiKey = (env.BEE_SMS_API_KEY ?? "").trim();
    this.baseUrl = (env.BEE_SMS_BASE_URL ?? "").trim() || undefined;
  }

  private getClient(): BeeSmsClient {
    if (!this.apiKey) throw new SmsError(503, "短信接码服务尚未配置");
    if (!this.client) {
      this.client = new BeeSmsClient({
        apiKey: this.apiKey,
        ...(this.baseUrl ? { baseUrl: this.baseUrl } : {}),
      });
    }
    return this.client;
  }

  getBalance(): Promise<number> {
    return this.getClient().getBalance();
  }

  async buyActivation(input: {
    service: string;
    country: number;
    amount?: number;
    operator?: string;
    phoneException?: string;
    maxPrice?: number;
    duration?: number;
    verificationType?: string;
  }): Promise<HeroSmsActivation[]> {
    if (input.duration !== undefined) throw new SmsError(422, "该线路暂不支持租号，请选择普通接码");
    if (input.verificationType && input.verificationType !== "sms") {
      throw new SmsError(422, "该线路仅支持短信验证码");
    }
    if (input.operator || input.phoneException) {
      throw new SmsError(422, "该线路不支持指定运营商或号段");
    }

    const count = input.amount ?? 1;
    const results: HeroSmsActivation[] = [];
    for (let i = 0; i < count; i += 1) {
      try {
        const order = await this.getClient().buyActivation({
          service: input.service,
          country: input.country,
          ...(input.maxPrice !== undefined ? { maxPriceUsd: input.maxPrice } : {}),
        });
        results.push({
          id: `${BEE_LOCAL_ID_PREFIX}${order.id}`,
          status: 4,
          phone: order.phone,
          service: input.service,
          country: order.countryCode,
          price: order.priceUsd,
          currency: order.currency || 840,
          verificationType: "sms",
          subtype: 1,
          canGetAnotherSms: false,
          ...(order.activationTime ? { createdAt: order.activationTime } : {}),
          ...(order.activationEndTime ? { expiredAt: order.activationEndTime } : {}),
        });
      } catch (error) {
        // Never drop numbers already paid for on the upstream: persist them and let partial settlement refund the rest.
        if (results.length > 0) break;
        throw error;
      }
    }
    return results;
  }

  async getStatus(activationId: string): Promise<LegacyStatus & { text?: string }> {
    const id = toBeeUpstreamId(activationId);
    const status = await this.getClient().getStatus(id);
    if (status.state === "cancel") {
      return { raw: "STATUS_CANCEL", state: "cancel", status: 8 };
    }
    if (status.state === "waiting") {
      return { raw: "STATUS_WAIT_CODE", state: "wait_code", status: 4 };
    }
    const detail = await this.getClient().getStatusV2(id).catch(() => null);
    const code = status.code || detail?.sms?.code || undefined;
    const text = detail?.sms?.text || undefined;
    return {
      raw: code ? `STATUS_OK:${code}` : "STATUS_OK",
      state: "ok",
      status: 6,
      ...(code ? { code } : {}),
      ...(text ? { text } : {}),
    };
  }

  async finishActivation(activationId: string): Promise<void> {
    await this.getClient().finishActivation(toBeeUpstreamId(activationId));
  }

  async requestAnotherSms(): Promise<void> {
    throw new SmsError(422, "该线路不支持重发短信");
  }

  async cancelActivation(activationId: string): Promise<void> {
    await this.getClient().cancelActivation(toBeeUpstreamId(activationId));
  }

  replaceActivation(): Promise<HeroSmsActivation | null> {
    throw new SmsError(422, "该线路不支持换号，请取消后重新购买");
  }

  getReactivateOptions(): Promise<HeroSmsExtendOption[]> {
    throw new SmsError(422, "该线路不支持复用号码");
  }

  reactivateActivation(): Promise<void> {
    throw new SmsError(422, "该线路不支持复用号码");
  }

  getProlongOptions(): Promise<HeroSmsExtendOption[]> {
    throw new SmsError(422, "该线路不支持续租");
  }

  prolongActivation(): Promise<void> {
    throw new SmsError(422, "该线路不支持续租");
  }

  getProlongHistory(): Promise<unknown[]> {
    throw new SmsError(422, "该线路不支持续租");
  }

  async listOtps(activationId: string): Promise<{ data: HeroSmsOtp[]; meta?: unknown }> {
    const detail = await this.getClient().getStatusV2(toBeeUpstreamId(activationId));
    if (!detail.sms || (!detail.sms.code && !detail.sms.text)) return { data: [] };
    return {
      data: [
        {
          id: activationId,
          smsCode: detail.sms.code,
          smsText: detail.sms.text,
          ...(detail.sms.dateTime ? { receivedAt: detail.sms.dateTime } : {}),
        },
      ],
    };
  }

  async getOffers(
    verificationType: SmsVerificationType,
    query?: HeroSmsOffersQuery,
  ): Promise<{ data: unknown }> {
    if (verificationType !== "sms") return { data: [] };
    let services = query?.services?.map((code) => code.toLowerCase());
    // Older clients sent HeroSMS's OpenAI code. Only use an unambiguous Bee catalogue match.
    if (services?.includes("dr")) {
      const catalog = await this.listServices();
      if (!catalog.some((item) => item.code === "dr")) {
        const matches = catalog.filter(({ name }) => /^(openai|chatgpt)(?:\s*[/,]\s*(chatgpt|openai))?$/i.test(name.trim()));
        services = services.flatMap((code) => code !== "dr" ? [code] : matches.length === 1 ? [matches[0].code] : []);
        if (!services.length) return { data: [] };
      }
    }
    const countries = query?.countries;
    const offers = await this.getClient().getPrices({
      ...(countries?.length === 1 ? { country: countries[0] } : {}),
      ...(services?.length === 1 ? { service: services[0] } : {}),
    });
    const serviceSet = services?.length ? new Set(services.map((s) => s.toLowerCase())) : null;
    const countrySet = countries?.length ? new Set(countries) : null;
    return {
      data: offers
        .filter((item) => (!serviceSet || serviceSet.has(item.service)) && (!countrySet || countrySet.has(item.country)))
        .map((item) => ({
          service: item.service,
          country: item.country,
          price: item.priceUsd,
          count: item.count,
        })),
    };
  }

  listServices() {
    return this.getClient().getServicesList();
  }

  async listCountries(): Promise<SmsCountryOption[]> {
    const cacheKey = this.baseUrl || "default";
    const cached = countryCache.get(cacheKey);
    if (cached && Date.now() - cached.at < COUNTRY_CACHE_TTL_MS) return cached.items;
    const rows = await this.getClient().getCountries();
    const items = rows.map((row) => ({
      id: row.id,
      name: row.nameZh || row.nameEn || `#${row.id}`,
      ...(row.nameEn ? { nameEn: row.nameEn } : {}),
    }));
    countryCache.set(cacheKey, { at: Date.now(), items });
    return items;
  }
}
