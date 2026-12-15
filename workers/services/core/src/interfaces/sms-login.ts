import type { IdentityUser } from './identity-repository.js';

export interface SmsProvider {
  send(phone: string, challenge: string): Promise<void>;
  check(phone: string, code: string, challenge: string): Promise<boolean>;
}
export interface SmsLoginRepository {
  cleanup(now: number): Promise<void>;
  budget(key: string, expires: number, limit: number): Promise<boolean>;
  reserve(phoneHash: string, id: string, now: number): Promise<boolean>;
  sent(id: string): Promise<void>;
  discard(id: string): Promise<void>;
  claim(phoneHash: string, id: string, now: number): Promise<boolean>;
  release(id: string): Promise<void>;
  consume(id: string, now: number): Promise<boolean>;
  findUser(phoneHash: string): Promise<IdentityUser | null>;
  createUser(phoneHash: string, phoneMasked: string, username: string, nickname: string): Promise<IdentityUser | null>;
  backfillPhoneMasked?(userId: number, phoneMasked: string): Promise<void>;
}
export interface SmsLoginSettings {
  ALIYUN_PNVS_ENABLED?: string;
  ALIYUN_PNVS_ACCESS_KEY_ID?: string;
  ALIYUN_PNVS_ACCESS_KEY_SECRET?: string;
  ALIYUN_PNVS_SIGN_NAME?: string;
  ALIYUN_PNVS_TEMPLATE_CODE?: string;
  ALIYUN_PNVS_SCHEME_NAME?: string;
  ALIYUN_PNVS_DAILY_LIMIT?: string;
  ALIYUN_PNVS_PRIVACY_URL?: string;
  ALIYUN_PNVS_TERMS_URL?: string;
  AUTH_PASSWORD_PEPPER?: string;
  JWT_SECRET?: string;
}
export class SmsLoginError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}
