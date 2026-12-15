import type {
  PlatformCredentialRecord,
  PlatformCredentialRepository,
  PublishingPlatform,
  VerifiedCredentialPlatform,
} from "../interfaces/platform-credential-repository.js";
import {
  CONNECTABLE_PLATFORMS,
  PLATFORM_SESSION_COOKIE_NAMES,
  type ConnectablePlatform,
} from "../interfaces/platform-connection.js";
import type { PlatformAccountProfile } from "../interfaces/platform-account-port.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const CSDN_FIELDS = new Set(["cookie", "username"]);
const JUEJIN_FIELDS = new Set([
  "cookie", "csrfToken", "aid", "uuid", "juejinUserId", "secUserId", "username",
  "avatarUrl", "mobile", "sessionKey",
]);
const WECHAT_MP_API_FIELDS = new Set([
  "authMode", "appId", "appSecret", "accountNickname", "accountType",
  "integrationMode", "publishAction", "callbackToken", "encodingAesKey", "autoReplyText",
  "aiReplyEnabled", "aiReplyPrompt",
]);
const CONNECT_ONLY_FIELDS = new Set(["cookie"]);

function toArrayBuffer(value: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(value.byteLength);
  new Uint8Array(buffer).set(value);
  return buffer;
}

export class PlatformCredentialError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly outcomeUnknown = false,
    /** Machine-readable reason forwarded to callers so a quota is not read as an outage. */
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = "PlatformCredentialError";
  }
}

export class PlatformCredentialService {
  constructor(
    private readonly credentials: PlatformCredentialRepository,
    private readonly encryptionKey: string | undefined,
  ) {}

  async status(userId: number, platform: ConnectablePlatform) {
    const record = await this.credentials.find(userId, platform);
    const status = await this.effectiveStatusFor(record);
    return { status,
      authorizedAt: record?.authorizedAt ?? null,
      accountName: record?.accountName ?? null,
      profile: status === "AUTHORIZED" && record?.accountProfile
        ? { ...record.accountProfile, verifiedAt: record.lastValidatedAt ?? null } : null,
    };
  }

  async statuses(userId: number) {
    const connections: Record<ConnectablePlatform, string> = Object.fromEntries(
      CONNECTABLE_PLATFORMS.map((platform) => [platform, "NOT_AUTHORIZED"]),
    ) as Record<ConnectablePlatform, string>;
    const profiles: Partial<Record<ConnectablePlatform, PlatformAccountProfile & { verifiedAt: string | null }>> = {};
    for (const record of await this.credentials.list(userId)) {
      connections[record.platform] = await this.effectiveStatusFor(record);
      if (connections[record.platform] === "AUTHORIZED" && record.accountProfile) {
        profiles[record.platform] = { ...record.accountProfile, verifiedAt: record.lastValidatedAt ?? null };
      }
    }
    return { connections, profiles };
  }

  async isAuthorized(userId: number, platform: ConnectablePlatform): Promise<boolean> {
    const record = await this.credentials.find(userId, platform);
    return (await this.effectiveStatusFor(record)) === "AUTHORIZED";
  }

  async save(userId: number, platform: ConnectablePlatform, credential: unknown, accountName: string | null,
    accountProfile?: PlatformAccountProfile | null): Promise<void> {
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new PlatformCredentialError(400, "凭证属主参数非法");
    const normalized = this.validateCredential(platform, credential, accountName);
    const encryptedCredential = await this.encrypt(userId, platform, normalized);
    const profile = this.validateAccountProfile(platform, accountProfile);
    await this.credentials.save({ userId, platform, encryptedCredential, accountName, accountProfile: profile });
  }

  async require(userId: number, platform: VerifiedCredentialPlatform): Promise<Record<string, string>> {
    return (await this.requireForVerification(userId, platform)).credential;
  }

  async requireForVerification(userId: number, platform: VerifiedCredentialPlatform) {
    const record = await this.credentials.find(userId, platform);
    if (!record || this.statusFor(record) !== "AUTHORIZED") {
      throw new PlatformCredentialError(409, "平台授权已失效，请重新授权");
    }
    try {
      const plaintext = await this.decrypt(userId, platform, record.encryptedCredential);
      const value: unknown = JSON.parse(decoder.decode(plaintext));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid credential");
      return { credential: value as Record<string, string>, reference: record.encryptedCredential,
        authorizedAt: record.authorizedAt ?? null };
    } catch {
      throw new PlatformCredentialError(503, "平台凭证无法读取，请重新授权");
    }
  }

  async saveAccountProfile(userId: number, platform: VerifiedCredentialPlatform, reference: string,
    profile: PlatformAccountProfile, verifiedAt: string): Promise<void> {
    if (!await this.credentials.saveAccountProfile(userId, platform, reference, profile, verifiedAt)) {
      throw new PlatformCredentialError(409, "授权已更改，请重新验证账号");
    }
  }

  async saveWechatAccountProfile(userId: number, value: PlatformAccountProfile) {
    const profile = this.validateAccountProfile("wechat_mp", value);
    if (!profile) throw new PlatformCredentialError(400, "微信公众号账号资料格式不正确");
    const verifiedAt = new Date().toISOString();
    if (!await this.credentials.saveWechatAccountProfile(userId, profile, verifiedAt)) {
      throw new PlatformCredentialError(409, "微信公众号授权已更改，请重新读取账号资料");
    }
    const connection = await this.status(userId, "wechat_mp");
    return { ...profile, verifiedAt, authorizedAt: connection.authorizedAt };
  }

  delete(userId: number, platform: ConnectablePlatform): Promise<void> {
    return this.credentials.delete(userId, platform);
  }

  markExpired(userId: number, platform: ConnectablePlatform): Promise<void> {
    return this.credentials.markExpired(userId, platform);
  }

  private statusFor(record: PlatformCredentialRecord | null) {
    if (!record) return "NOT_AUTHORIZED" as const;
    if (record.status === "EXPIRED") return "EXPIRED" as const;
    if (record.status !== "ACTIVE" || !record.encryptedCredential) return "NOT_AUTHORIZED" as const;
    return "AUTHORIZED" as const;
  }

  private async effectiveStatusFor(record: PlatformCredentialRecord | null) {
    const base = this.statusFor(record);
    if (base !== "AUTHORIZED" || !record || !this.encryptionKey?.trim()) return base;
    try {
      await this.decryptOpaque(
        record.userId,
        record.platform,
        record.encryptedCredential,
        `platform-credential:v1:${record.platform}:${record.userId}`,
      );
      return "AUTHORIZED" as const;
    } catch {
      return "EXPIRED" as const;
    }
  }

  private validateCredential(platform: ConnectablePlatform, value: unknown, accountName: string | null): Record<string, string> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new PlatformCredentialError(400, "平台凭证格式不正确");
    }
    const raw = value as Record<string, unknown>;
    if (platform === "wechat_mp" && raw.authMode === "developer_api") {
      const entries = Object.entries(raw).filter(([, item]) => item !== undefined && item !== null && item !== "");
      if (entries.length === 0 || entries.length > WECHAT_MP_API_FIELDS.size
        || entries.some(([key, item]) => !WECHAT_MP_API_FIELDS.has(key) || typeof item !== "string" || item.length > 4_096)) {
        throw new PlatformCredentialError(400, "平台凭证格式不正确");
      }
      const credential = Object.fromEntries(entries.map(([key, item]) => [key, (item as string).trim()]));
      if (!/^wx[0-9a-fA-F]{16}$/.test(credential.appId ?? "")
        || !/^[A-Za-z0-9]{16,64}$/.test(credential.appSecret ?? "")) {
        throw new PlatformCredentialError(400, "平台凭证信息不完整");
      }
      if (accountName !== null && (typeof accountName !== "string" || accountName.trim().length > 200)) {
        throw new PlatformCredentialError(400, "平台账号名称格式不正确");
      }
      return credential;
    }
    const fields = platform === "csdn" ? CSDN_FIELDS
      : platform === "juejin" ? JUEJIN_FIELDS : CONNECT_ONLY_FIELDS;
    const entries = Object.entries(raw);
    if (entries.length === 0 || entries.length > fields.size
      || entries.some(([key, item]) => !fields.has(key) || typeof item !== "string" || item.length > 16_384)) {
      throw new PlatformCredentialError(400, "平台凭证格式不正确");
    }
    const credential = Object.fromEntries(entries.map(([key, item]) => [key, (item as string).trim()]));
    if (["cookie", "csrfToken"].some((key) => credential[key] && /[\r\n]/.test(credential[key]!))) {
      throw new PlatformCredentialError(400, "平台凭证格式不正确");
    }
    if (!credential.cookie) throw new PlatformCredentialError(400, "平台凭证信息不完整");
    if (platform !== "juejin") {
      const cookieNames = new Set(credential.cookie.split(";").map((item) => item.trim().split("=", 1)[0]));
      if (!PLATFORM_SESSION_COOKIE_NAMES[platform].some((name) => cookieNames.has(name))) {
        throw new PlatformCredentialError(400, "未检测到该平台的登录会话");
      }
    }
    if (accountName !== null && (typeof accountName !== "string" || accountName.trim().length > 200)) {
      throw new PlatformCredentialError(400, "平台账号名称格式不正确");
    }
    return credential;
  }

  private validateAccountProfile(platform: ConnectablePlatform, value?: PlatformAccountProfile | null): PlatformAccountProfile | null {
    if (value == null) return null;
    if (platform !== "wechat_mp" || typeof value !== "object") {
      throw new PlatformCredentialError(400, "平台账号资料格式不正确");
    }
    const nickname = typeof value.nickname === "string" ? value.nickname.trim().slice(0, 200) : "";
    const username = typeof value.username === "string" && value.username.trim()
      ? value.username.trim().slice(0, 100)
      : null;
    let avatarUrl: string | null = null;
    if (typeof value.avatarUrl === "string") {
      try {
        const url = new URL(value.avatarUrl);
        if (url.protocol === "https:" && !url.username && !url.password
          && ["wx.qlogo.cn", "thirdwx.qlogo.cn", "mmbiz.qpic.cn"].includes(url.hostname)) avatarUrl = url.href;
      } catch { /* Ignore malformed optional avatar URLs. */ }
    }
    return nickname ? { username, nickname, avatarUrl } : null;
  }

  private async encrypt(userId: number, platform: ConnectablePlatform, value: Record<string, string>): Promise<string> {
    return this.encryptOpaque(userId, platform, JSON.stringify(value), `platform-credential:v1:${platform}:${userId}`);
  }

  private async encryptOpaque(userId: number, platform: ConnectablePlatform, value: string, context: string): Promise<string> {
    const key = await this.importKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const additionalData = encoder.encode(context);
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData, tagLength: 128 }, key, encoder.encode(value),
    );
    return `v1.${this.toBase64Url(iv)}.${this.toBase64Url(new Uint8Array(ciphertext))}`;
  }

  private async decrypt(userId: number, platform: VerifiedCredentialPlatform, value: string): Promise<Uint8Array> {
    return this.decryptOpaque(userId, platform, value, `platform-credential:v1:${platform}:${userId}`);
  }

  private async decryptOpaque(userId: number, platform: ConnectablePlatform, value: string, context: string): Promise<Uint8Array> {
    const [version, encodedIv, encodedCiphertext, ...extra] = value.split(".");
    if (version !== "v1" || !encodedIv || !encodedCiphertext || extra.length > 0) throw new Error("invalid ciphertext");
    return new Uint8Array(await crypto.subtle.decrypt({
      name: "AES-GCM",
      iv: toArrayBuffer(this.fromBase64Url(encodedIv)),
      additionalData: encoder.encode(context),
      tagLength: 128,
    }, await this.importKey(), toArrayBuffer(this.fromBase64Url(encodedCiphertext))));
  }

  private async importKey(): Promise<CryptoKey> {
    const encoded = this.encryptionKey?.trim();
    if (!encoded) throw new PlatformCredentialError(503, "平台凭证加密密钥尚未配置");
    let raw: Uint8Array;
    try {
      const binary = atob(encoded);
      raw = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    } catch {
      throw new PlatformCredentialError(503, "平台凭证加密密钥配置无效");
    }
    if (raw.byteLength !== 32) throw new PlatformCredentialError(503, "平台凭证加密密钥配置无效");
    return crypto.subtle.importKey("raw", toArrayBuffer(raw), "AES-GCM", false, ["encrypt", "decrypt"]);
  }

  private toBase64Url(value: Uint8Array): string {
    let binary = "";
    for (const byte of value) binary += String.fromCharCode(byte);
    return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  }

  private fromBase64Url(value: string): Uint8Array {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("invalid base64url");
    const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
    const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  }
}
