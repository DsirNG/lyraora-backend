import { maskSecret } from "@dinqor/worker-runtime";
import { decryptSecret, encryptSecret } from "./secret-service.js";
import type { WechatCredentialRepository, WechatMiniappEnvironment } from "../interfaces/wechat-credential-repository.js";

export type ResolvedWechatCredential =
  | { kind: "configured"; appId: string; appSecret: string; envVersion?: WechatMiniappEnvironment }
  | { kind: "unconfigured"; reason?: "credentials_missing" }
  | { kind: "invalid"; reason?: "encryption_key_missing" | "encryption_key_invalid" | "decrypt_failed" };

export function wechatEnvironment(value?: string): WechatMiniappEnvironment {
  return value === "develop" || value === "release" ? value : "trial";
}

export class WechatCredentialService {
  constructor(private readonly credentials: WechatCredentialRepository, private readonly fallbackEnvironment?: string) {}

  async adminView(encryptionKey?: string) {
    const stored = await this.credentials.findWechatCredential();
    const decrypted = stored?.encryptedAppSecret
      ? await decryptSecret(stored.encryptedAppSecret, encryptionKey)
      : null;
    return { appId: stored?.appId ?? null, secretConfigured: Boolean(stored?.encryptedAppSecret),
      secretHint: maskSecret(decrypted),
      updatedAt: stored?.updatedAt ?? null, envVersion: stored?.envVersion ?? wechatEnvironment(this.fallbackEnvironment) };
  }

  async saveAdminCredential(appId: string, appSecret: string, encryptionKey?: string, envVersion?: WechatMiniappEnvironment) {
    const stored = await this.credentials.findWechatCredential();
    // Environment-only edits retain the write-only secret, but may not move it to another AppID.
    if (!appSecret && (!stored || stored.appId !== appId)) return { kind: "secret_required" as const };
    const encryptedAppSecret = appSecret ? await encryptSecret(appSecret, encryptionKey) : stored!.encryptedAppSecret;
    if (!encryptedAppSecret) return { kind: "unconfigured" as const };
    const selected = envVersion ?? stored?.envVersion ?? wechatEnvironment(this.fallbackEnvironment);
    const saved = await this.credentials.saveWechatCredential(appId, encryptedAppSecret, selected);
    const plainSecret = appSecret || (await decryptSecret(encryptedAppSecret, encryptionKey));
    return saved ? { kind: "saved" as const, view: { appId: saved.appId, secretConfigured: true,
      secretHint: maskSecret(plainSecret),
      updatedAt: saved.updatedAt, envVersion: selected } } : { kind: "save_failed" as const };
  }

  deleteAdminCredential(): Promise<void> { return this.credentials.deleteWechatCredential(); }

  async resolve(fallbackAppId: string | undefined, fallbackAppSecret: string | undefined, encryptionKey: string | undefined): Promise<ResolvedWechatCredential> {
    // Compatibility arguments contain only resolved administration settings.
    if (!encryptionKey && fallbackAppId && fallbackAppSecret) {
      return { kind: "configured", appId: fallbackAppId, appSecret: fallbackAppSecret,
        envVersion: wechatEnvironment(this.fallbackEnvironment) };
    }
    const stored = await this.credentials.findWechatCredential();
    if (stored) {
      if (!encryptionKey) return { kind: "invalid", reason: "encryption_key_missing" };
      try {
        if (atob(encryptionKey.trim()).length !== 32) return { kind: "invalid", reason: "encryption_key_invalid" };
      } catch { return { kind: "invalid", reason: "encryption_key_invalid" }; }
      const appSecret = await decryptSecret(stored.encryptedAppSecret, encryptionKey);
      return appSecret ? { kind: "configured", appId: stored.appId, appSecret,
        envVersion: stored.envVersion ?? wechatEnvironment(this.fallbackEnvironment) } : { kind: "invalid", reason: "decrypt_failed" };
    }
    return fallbackAppId && fallbackAppSecret
      ? { kind: "configured", appId: fallbackAppId, appSecret: fallbackAppSecret,
        envVersion: wechatEnvironment(this.fallbackEnvironment) } : { kind: "unconfigured", reason: "credentials_missing" };
  }
}
