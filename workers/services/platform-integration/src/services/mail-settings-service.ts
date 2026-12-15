import { maskSecret } from "@dinqor/worker-runtime";
import type { MailSettingsRepository } from "../interfaces/mail-settings-repository.js";
export class MailSettingsError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
interface MailEnvironment {
  RESEND_API_KEY?: string;
  MAIL_FROM?: string;
  MAIL_CREDENTIAL_ENCRYPTION_KEY?: string;
  PLATFORM_CREDENTIAL_ENCRYPTION_KEY?: string;
}
const encode = (value: Uint8Array) => btoa(String.fromCharCode(...value));
const decode = (value: string) =>
  Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
/** Managed settings override environment credentials, including an explicit disable. */
export class MailSettingsService {
  constructor(
    private readonly repository: MailSettingsRepository,
    private readonly env: MailEnvironment,
  ) {}
  private keyBytes() {
    try {
      const bytes = decode(
        this.env.MAIL_CREDENTIAL_ENCRYPTION_KEY ??
          this.env.PLATFORM_CREDENTIAL_ENCRYPTION_KEY ??
          "",
      );
      return bytes.length === 32 ? bytes : null;
    } catch {
      return null;
    }
  }
  private async key() {
    const bytes = this.keyBytes();
    if (!bytes) throw new MailSettingsError(503, "邮件凭据加密密钥未正确配置");
    return crypto.subtle.importKey(
      "raw",
      bytes.buffer as ArrayBuffer,
      "AES-GCM",
      false,
      ["encrypt", "decrypt"],
    );
  }
  private async encrypt(value: string) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: new TextEncoder().encode("mail:resend:v1"),
      },
      await this.key(),
      new TextEncoder().encode(value),
    );
    return `v1.${encode(iv)}.${encode(new Uint8Array(cipher))}`;
  }
  private async decrypt(value: string) {
    try {
      const [version, iv, cipher, extra] = value.split(".");
      if (version !== "v1" || !iv || !cipher || extra) throw new Error();
      return new TextDecoder().decode(
        await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: decode(iv).buffer as ArrayBuffer,
            additionalData: new TextEncoder().encode("mail:resend:v1"),
          },
          await this.key(),
          decode(cipher).buffer as ArrayBuffer,
        ),
      );
    } catch {
      throw new MailSettingsError(503, "邮件凭据无法读取，请重新保存 API Key");
    }
  }
  async view() {
    const row = await this.repository.find();
    let rawKey: string | null = null;
    if (row) {
      if (row.encryptedApiKey) {
        try {
          rawKey = await this.decrypt(row.encryptedApiKey);
        } catch {
          rawKey = null;
        }
      }
    } else {
      rawKey = this.env.RESEND_API_KEY ?? null;
    }
    return {
      provider: "resend",
      enabled:
        row?.enabled ?? !!(this.env.RESEND_API_KEY && this.env.MAIL_FROM),
      sender: row?.sender ?? this.env.MAIL_FROM ?? "",
      apiKeyConfigured: row ? !!row.encryptedApiKey : !!this.env.RESEND_API_KEY,
      apiKeyHint: maskSecret(rawKey),
      encryptionReady: !!this.keyBytes(),
      source: row || rawKey ? "admin" : "unconfigured",
      updatedAt: row?.updatedAt ?? null,
      updatedBy: row?.updatedBy ?? null,
      supplierBalance: null,
    };
  }
  async save(input: Record<string, unknown>, adminId: number) {
    if (
      typeof input.enabled !== "boolean" ||
      typeof input.sender !== "string" ||
      input.sender.length > 254 ||
      /[\r\n]/.test(input.sender) ||
      !/^(?:[^<>\r\n]+<[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)$/.test(
        input.sender.trim(),
      ) ||
      (input.apiKey !== undefined && typeof input.apiKey !== "string") ||
      (input.clearApiKey !== undefined &&
        typeof input.clearApiKey !== "boolean")
    )
      throw new MailSettingsError(400, "邮件配置参数不合法");
    const key = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (
      key &&
      (key.length > 1000 ||
        /\s|[\u0000-\u001f\u007f]/.test(key) ||
        input.clearApiKey)
    )
      throw new MailSettingsError(400, "API Key 格式不正确");
    const stored = await this.repository.find();
    let encryptedApiKey = stored?.encryptedApiKey ?? null;
    if (input.clearApiKey) encryptedApiKey = null;
    else if (key) encryptedApiKey = await this.encrypt(key);
    else if (!stored && input.enabled && this.env.RESEND_API_KEY)
      encryptedApiKey = await this.encrypt(this.env.RESEND_API_KEY);
    if (input.enabled && !encryptedApiKey)
      throw new MailSettingsError(400, "请先配置邮件 API Key");
    await this.repository.save({
      enabled: input.enabled,
      sender: input.sender.trim(),
      encryptedApiKey,
      updatedBy: adminId,
      updatedAt: new Date().toISOString(),
    });
    return this.view();
  }
  async runtime() {
    const row = await this.repository.find();
    if (!row)
      return {
        RESEND_API_KEY: this.env.RESEND_API_KEY,
        MAIL_FROM: this.env.MAIL_FROM,
      };
    return {
      RESEND_API_KEY:
        row.enabled && row.encryptedApiKey
          ? await this.decrypt(row.encryptedApiKey)
          : undefined,
      MAIL_FROM: row.sender,
    };
  }
  logs(start: string, end: string, size: number, offset: number) {
    return this.repository.logs(start, end, size, offset);
  }
  async deliver(
    kind: string,
    email: string,
    send: () => Promise<Response>,
  ): Promise<boolean> {
    const id = crypto.randomUUID(),
      at = email.lastIndexOf("@");
    await this.repository.start(id, kind, `***${email.slice(at)}`);
    let response: Response;
    try {
      response = await send();
    } catch {
      await this.repository.finish(id, "UNKNOWN", null);
      return false;
    }
    await response.body?.cancel();
    await this.repository.finish(
      id,
      response.ok ? "ACCEPTED" : "FAILED",
      response.status,
    );
    return response.ok;
  }
}
