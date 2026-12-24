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

export const SMS_PROVIDERS = ["herosms", "bee"] as const;
export type SmsProviderName = (typeof SMS_PROVIDERS)[number];

export interface SmsServiceOption {
  code: string;
  name: string;
}

export function isSmsServiceCode(provider: SmsProviderName, code: string): boolean {
  return provider === "bee" ? /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(code) : /^[a-z]{2,4}$/i.test(code);
}

export interface SmsCountryOption {
  id: number;
  name: string;
  nameEn?: string;
}

export interface SmsActivationRecord {
  id: string;
  userId: number;
  provider: SmsProviderName;
  service: string;
  country: number;
  phone: string;
  operator: string;
  costMilli?: number;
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

export interface Charge {
  key: string;
  amount: number;
  fingerprint: string;
  state: string;
  target: number;
}
export interface SmsBilling {
  open(user: number, request: string, fingerprint: string, operation: string, amount: number): Promise<Charge>;
  claim(user: number, charge: Charge): Promise<void>;
  close(user: number, charge: Charge, failed: boolean): Promise<void>;
  flush(user: number): Promise<void>;
}

export interface SmsRepository {
  restart(record: SmsActivationRecord, charge: Charge): Promise<void>;
  completePurchase(records: SmsActivationRecord[], key: string, difference: number): Promise<void>;
  purchased(key: string, user: number): Promise<SmsActivationRecord[]>;
  findById(id: string): Promise<SmsActivationRecord | null>;
  findByUser(
    userId: number,
    options?: { status?: number; limit?: number; provider?: SmsProviderName },
  ): Promise<SmsActivationRecord[]>;
  update(id: string, patch: SmsActivationPatch, updatedAt: string): Promise<void>;
  replaceId(oldId: string, next: SmsActivationRecord): Promise<void>;
}

/** Provider port implemented by the HeroSMS mapper and replaced by fakes in tests. */
export interface SmsProviderPort {
  getBalance(): Promise<number>;
  buyActivation(input: BuyActivationInput): Promise<HeroSmsActivation[]>;
  getStatus(activationId: string): Promise<LegacyStatus>;
  finishActivation(activationId: string): Promise<void>;
  requestAnotherSms(activationId: string): Promise<void>;
  cancelActivation(activationId: string): Promise<void>;
  replaceActivation(activationId: string): Promise<HeroSmsActivation | null>;
  getReactivateOptions(activationId: string): Promise<HeroSmsExtendOption[]>;
  reactivateActivation(activationId: string, duration?: number): Promise<void>;
  getProlongOptions(activationId: string): Promise<HeroSmsExtendOption[]>;
  prolongActivation(activationId: string, duration: number): Promise<void>;
  getProlongHistory(activationId: string): Promise<unknown[]>;
  listOtps(
    activationId: string,
    query?: { page?: number; size?: number },
  ): Promise<{ data: HeroSmsOtp[]; meta?: unknown }>;
  getOffers(
    verificationType: SmsVerificationType,
    query?: HeroSmsOffersQuery,
  ): Promise<{ data: unknown; meta?: unknown }>;
  listServices(): Promise<SmsServiceOption[]>;
  listCountries?(): Promise<SmsCountryOption[]>;
}
