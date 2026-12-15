import { deriveMasterSubkey } from "@dinqor/worker-runtime";
import {
  AuthenticatorError,
  type AuthenticatorCipher,
  type TotpAlgorithm,
  type TotpDigits,
} from "../interfaces/authenticator-repository.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64(text: string): Uint8Array | null {
  try {
    const binary = atob(text.trim());
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function encodeHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/**
 * Encrypts TOTP seeds with AES-GCM and user+record AAD so database rows cannot
 * be transplanted across users or records.
 */
export class AesAuthenticatorCipher implements AuthenticatorCipher {
  constructor(
    private readonly masterKey?: string,
    private readonly dedicatedKey?: string,
  ) {}

  private rootKeyMaterial(): string | undefined {
    const dedicated = this.dedicatedKey?.trim();
    if (dedicated) {
      const raw = decodeBase64(dedicated);
      if (!raw || raw.byteLength !== 32) {
        throw new AuthenticatorError(503, "验证器加密密钥配置无效");
      }
      return dedicated;
    }
    return this.masterKey?.trim() || undefined;
  }

  private async aesKey(): Promise<CryptoKey> {
    const derived = await deriveMasterSubkey(this.rootKeyMaterial(), "user-authenticator-totp:v1");
    const raw = derived ? decodeBase64(derived) : null;
    if (!raw || raw.byteLength !== 32) {
      throw new AuthenticatorError(503, "验证器加密服务尚未配置");
    }
    return crypto.subtle.importKey(
      "raw",
      toArrayBuffer(raw),
      { name: "AES-GCM" },
      false,
      ["encrypt", "decrypt"],
    );
  }

  private async hmacKey(): Promise<CryptoKey> {
    const derived = await deriveMasterSubkey(this.rootKeyMaterial(), "user-authenticator-fingerprint:v1");
    const raw = derived ? decodeBase64(derived) : null;
    if (!raw || raw.byteLength !== 32) {
      throw new AuthenticatorError(503, "验证器加密服务尚未配置");
    }
    return crypto.subtle.importKey(
      "raw",
      toArrayBuffer(raw),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
  }

  private aad(userId: number, recordId: string): ArrayBuffer {
    return toArrayBuffer(encoder.encode(`user-authenticator:${userId}:${recordId}:v1`));
  }

  async encrypt(userId: number, recordId: string, base32Secret: string): Promise<string> {
    const key = await this.aesKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: this.aad(userId, recordId) },
      key,
      toArrayBuffer(encoder.encode(base32Secret)),
    );
    return `v1.${encodeBase64(iv)}.${encodeBase64(new Uint8Array(ciphertext))}`;
  }

  async decrypt(userId: number, recordId: string, ciphertext: string): Promise<string> {
    const [version, encodedIv, encodedData, extra] = ciphertext.split(".");
    const iv = encodedIv ? decodeBase64(encodedIv) : null;
    const data = encodedData ? decodeBase64(encodedData) : null;
    if (version !== "v1" || !iv || iv.byteLength !== 12 || !data || extra !== undefined) {
      throw new AuthenticatorError(500, "验证器密钥无法读取，请重新导入该账号");
    }
    const key = await this.aesKey();
    try {
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: this.aad(userId, recordId) },
        key,
        toArrayBuffer(data),
      );
      return decoder.decode(plain);
    } catch {
      throw new AuthenticatorError(500, "验证器密钥无法读取，请重新导入该账号");
    }
  }

  async fingerprint(
    userId: number,
    base32Secret: string,
    algorithm: TotpAlgorithm,
    digits: TotpDigits,
    period: number,
  ): Promise<string> {
    const key = await this.hmacKey();
    const payload = encoder.encode(`${userId}:${base32Secret}:${algorithm}:${digits}:${period}`);
    const signature = await crypto.subtle.sign("HMAC", key, toArrayBuffer(payload));
    return encodeHex(new Uint8Array(signature));
  }
}
