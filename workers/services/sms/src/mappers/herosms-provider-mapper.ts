import {
  HeroSmsClient,
  type BuyActivationInput,
  type HeroSmsActivation,
  type HeroSmsExtendOption,
  type HeroSmsOffersQuery,
  type HeroSmsOtp,
  type LegacyStatus,
} from "@dinqor/herosms-client";
import type { SmsCountryOption, SmsProviderPort, SmsVerificationType } from "../interfaces/sms.js";
import { SmsError } from "../services/sms-error.js";

export interface HeroSmsProviderEnvironment {
  HERO_SMS_API_KEY?: string;
  HERO_SMS_BASE_URL?: string;
}

/** Adapts the HeroSMS SDK to the service port; credentials are read per request from resolved settings. */
export class HeroSmsProviderMapper implements SmsProviderPort {
  private readonly apiKey: string;
  private readonly baseUrl: string | undefined;
  private client: HeroSmsClient | null = null;

  constructor(env: HeroSmsProviderEnvironment) {
    this.apiKey = (env.HERO_SMS_API_KEY ?? "").trim();
    this.baseUrl = (env.HERO_SMS_BASE_URL ?? "").trim() || undefined;
  }

  private getClient(): HeroSmsClient {
    if (!this.apiKey) throw new SmsError(503, "短信接码服务尚未配置");
    if (!this.client) {
      this.client = new HeroSmsClient({ apiKey: this.apiKey, baseUrl: this.baseUrl });
    }
    return this.client;
  }

  getBalance(): Promise<number> {
    return this.getClient().getBalance();
  }

  buyActivation(input: BuyActivationInput): Promise<HeroSmsActivation[]> {
    return this.getClient().buyActivation(input);
  }

  getStatus(activationId: string): Promise<LegacyStatus> {
    return this.getClient().getStatus(activationId);
  }

  finishActivation(activationId: string): Promise<void> {
    return this.getClient().finishActivation(activationId);
  }

  async requestAnotherSms(activationId: string): Promise<void> {
    await this.getClient().setStatus(activationId, 3);
  }

  cancelActivation(activationId: string): Promise<void> {
    return this.getClient().cancelActivation(activationId);
  }

  replaceActivation(activationId: string): Promise<HeroSmsActivation | null> {
    return this.getClient().replaceActivation(activationId);
  }

  getReactivateOptions(activationId: string): Promise<HeroSmsExtendOption[]> {
    return this.getClient().getReactivateOptions(activationId);
  }

  reactivateActivation(activationId: string, duration?: number): Promise<void> {
    return this.getClient().reactivateActivation(activationId, duration);
  }

  getProlongOptions(activationId: string): Promise<HeroSmsExtendOption[]> {
    return this.getClient().getProlongOptions(activationId);
  }

  prolongActivation(activationId: string, duration: number): Promise<void> {
    return this.getClient().prolongActivation(activationId, duration);
  }

  getProlongHistory(activationId: string): Promise<unknown[]> {
    return this.getClient().getProlongHistory(activationId);
  }

  listOtps(
    activationId: string,
    query?: { page?: number; size?: number },
  ): Promise<{ data: HeroSmsOtp[]; meta?: unknown }> {
    return this.getClient().listOtps(activationId, query);
  }

  getOffers(
    verificationType: SmsVerificationType,
    query?: HeroSmsOffersQuery,
  ): Promise<{ data: Record<string, unknown>; meta?: unknown }> {
    return this.getClient().getOffers(verificationType, query);
  }

  async listServices() {
    const raw = await this.getClient().getServicesList(undefined, "en");
    const rows = Array.isArray(raw) ? raw : (raw as { services?: unknown } | null)?.services;
    if (!Array.isArray(rows)) throw new SmsError(502, "服务目录暂不可用");
    return rows.flatMap((item) =>
      typeof item?.code === "string" && typeof item?.name === "string"
        ? [{ code: item.code, name: item.name }] : [],
    );
  }

  async listCountries(): Promise<SmsCountryOption[]> {
    const raw = await this.getClient().getCountries();
    const result: SmsCountryOption[] = [];
    const push = (idRaw: unknown, value: unknown) => {
      const id = Number(idRaw);
      if (!Number.isInteger(id) || id < 0 || id > 999) return;
      if (value && typeof value === "object") {
        const row = value as Record<string, unknown>;
        const nameZh = typeof row.chn === "string" && row.chn.trim() ? row.chn.trim() : undefined;
        const nameEn = typeof row.eng === "string" && row.eng.trim() ? row.eng.trim() : undefined;
        result.push({ id, name: nameZh || nameEn || `#${id}`, ...(nameEn ? { nameEn } : {}) });
      } else if (typeof value === "string" && value.trim()) {
        result.push({ id, name: value.trim() });
      }
    };
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item && typeof item === "object") push((item as Record<string, unknown>).id, item);
      }
    } else if (raw && typeof raw === "object") {
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) push(key, value);
    }
    return result.sort((a, b) => a.id - b.id);
  }
}
