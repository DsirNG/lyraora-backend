import {
  HeroSmsClient,
  type BuyActivationInput,
  type HeroSmsActivation,
  type HeroSmsExtendOption,
  type HeroSmsOffersQuery,
  type HeroSmsOtp,
  type LegacyStatus,
} from "@dinqor/herosms-client";
import type { SmsProviderPort, SmsVerificationType } from "../interfaces/sms.js";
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
}
