import type { SmsLoginSettings } from './sms-login.js';

export interface PhoneCredentialRepository {
  resolve<T extends SmsLoginSettings>(settings: T): Promise<T>;
  importLegacy(settings: SmsLoginSettings, actor: number): Promise<{ id: string }>;
}
