import type {
  BuyActivationInput,
  HeroSmsActivation,
  HeroSmsExtendOption,
  HeroSmsOffersQuery,
  HeroSmsOtp,
  LegacyStatus,
} from "@dinqor/herosms-client";

export const SMS_VERIFICATION_TYPES = ["sms", "call", "voice"] as const;
export type SmsVerificationType = (typeof SMS_VERIFICATION_TYPES)[number];

export const SMS_RENT_DURATIONS = [24, 72, 168, 336, 720, 1440, 2160, 4320] as const;

export interface SmsActivationRecord {
  id: string;
  userId: number;
  service: string;
  country: number;
  phone: string;
  operator: string;
  price: number;
  currency: number;
  verificationType: string;
  subtype: number;
  durationHours: number | null;
  status: number;
  providerStatus: string;
  smsCode: string;
  smsText: string;
  otpReceivedAt: string | null;
  canGetAnotherSms: boolean;
  activationTime: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SmsActivationPatch {
  phone?: string;
  operator?: string;
  price?: number;
  currency?: number;
  verificationType?: string;
  subtype?: number;
  durationHours?: number | null;
  status?: number;
  providerStatus?: string;
  smsCode?: string;
  smsText?: string;
  otpReceivedAt?: string | null;
  canGetAnotherSms?: boolean;
  activationTime?: string | null;
  expiresAt?: string | null;
}

export interface SmsRepository {
  insert(record: SmsActivationRecord): Promise<void>;
  findById(id: string): Promise<SmsActivationRecord | null>;
  findByUser(userId: number, options?: { status?: number; limit?: number }): Promise<SmsActivationRecord[]>;
  update(id: string, patch: SmsActivationPatch, updatedAt: string): Promise<void>;
  replaceId(oldId: string, next: SmsActivationRecord): Promise<void>;
}

/** Provider port implemented by the HeroSMS mapper and replaced by fakes in tests. */
export interface SmsProviderPort {
  getBalance(): Promise<number>;
  buyActivation(input: BuyActivationInput): Promise<HeroSmsActivation[]>;
  getStatus(activationId: string): Promise<LegacyStatus>;
  finishActivation(activationId: string): Promise<void>;
  cancelActivation(activationId: string): Promise<void>;
  replaceActivation(activationId: string): Promise<HeroSmsActivation | null>;
  getReactivateOptions(activationId: string): Promise<HeroSmsExtendOption[]>;
  reactivateActivation(activationId: string, duration?: number): Promise<void>;
  getProlongOptions(activationId: string): Promise<HeroSmsExtendOption[]>;
  prolongActivation(activationId: string, duration: number): Promise<void>;
  getProlongHistory(activationId: string): Promise<unknown[]>;
  listOtps(activationId: string, query?: { page?: number; size?: number }): Promise<{ data: HeroSmsOtp[]; meta?: unknown }>;
  getOffers(
    verificationType: SmsVerificationType,
    query?: HeroSmsOffersQuery,
  ): Promise<{ data: Record<string, unknown>; meta?: unknown }>;
}
