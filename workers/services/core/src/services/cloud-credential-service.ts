import type { PhoneCredentialRepository } from '../interfaces/cloud-credential.js';
import type { SmsLoginSettings } from '../interfaces/sms-login.js';

export class CloudCredentialService {
  constructor(private readonly credentials: PhoneCredentialRepository) {}

  resolvePhoneSettings<T extends SmsLoginSettings>(settings: T): Promise<T> {
    return this.credentials.resolve(settings);
  }

  importLegacyPhone(settings: SmsLoginSettings, actor: number): Promise<{ id: string }> {
    return this.credentials.importLegacy(settings, actor);
  }
}
