import {
  AuthenticatorError,
  type TotpAlgorithm,
  type TotpDigits,
} from "../interfaces/authenticator-repository.js";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_LOOKUP = new Map(
  [...BASE32_ALPHABET].map((char, index) => [char, index]),
);

export interface ParsedTotpSpec {
  issuer: string;
  accountName: string;
  secret: string;
  algorithm: TotpAlgorithm;
  digits: TotpDigits;
  period: number;
}

/** Normalizes user-entered or QR-extracted Base32 secrets by stripping spaces, hyphens and padding. */
export function normalizeBase32Secret(rawSecret: string): string {
  const cleaned = rawSecret
    .trim()
    .replace(/[\s-]+/g, "")
    .replace(/=+$/g, "")
    .toUpperCase();
  if (cleaned.length < 8 || cleaned.length > 256) {
    throw new AuthenticatorError(400, "2FA 密钥长度无效，请检查密钥是否完整");
  }
  for (const char of cleaned) {
    if (!BASE32_LOOKUP.has(char)) {
      throw new AuthenticatorError(400, "2FA 密钥格式不正确，仅支持 Base32 字符（A-Z、2-7）");
    }
  }
  const decoded = decodeBase32(cleaned);
  if (decoded.byteLength < 5) {
    throw new AuthenticatorError(400, "2FA 密钥长度无效，请检查密钥是否完整");
  }
  return cleaned;
}

export function decodeBase32(normalizedSecret: string): Uint8Array {
  let buffer = 0;
  let bitsLeft = 0;
  const output: number[] = [];
  for (const char of normalizedSecret) {
    const value = BASE32_LOOKUP.get(char);
    if (value === undefined) {
      throw new AuthenticatorError(400, "2FA 密钥格式不正确，仅支持 Base32 字符（A-Z、2-7）");
    }
    buffer = (buffer << 5) | value;
    bitsLeft += 5;
    if (bitsLeft >= 8) {
      bitsLeft -= 8;
      output.push((buffer >> bitsLeft) & 0xff);
    }
  }
  return Uint8Array.from(output);
}

export function normalizeAlgorithm(value?: string): TotpAlgorithm {
  const upper = (value ?? "SHA1").trim().toUpperCase().replace(/^HMAC-/, "").replace(/-/g, "");
  if (upper === "SHA1" || upper === "SHA256" || upper === "SHA512") return upper;
  throw new AuthenticatorError(400, "不支持的动态口令算法，仅支持 SHA1、SHA256、SHA512");
}

export function normalizeDigits(value?: number): TotpDigits {
  const parsed = value === undefined ? 6 : Number(value);
  if (parsed === 6 || parsed === 7 || parsed === 8) return parsed;
  throw new AuthenticatorError(400, "动态口令位数仅支持 6、7 或 8 位");
}

export function normalizePeriod(value?: number): number {
  const parsed = value === undefined ? 30 : Number(value);
  if (Number.isInteger(parsed) && parsed >= 10 && parsed <= 120) return parsed;
  throw new AuthenticatorError(400, "动态口令刷新周期须为 10 到 120 秒之间的整数");
}

function webCryptoHash(algorithm: TotpAlgorithm): "SHA-1" | "SHA-256" | "SHA-512" {
  if (algorithm === "SHA256") return "SHA-256";
  if (algorithm === "SHA512") return "SHA-512";
  return "SHA-1";
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/** Computes an RFC 6238 TOTP code for a given counter step. */
export async function generateHotpForCounter(
  normalizedSecret: string,
  counter: bigint,
  algorithm: TotpAlgorithm,
  digits: TotpDigits,
): Promise<string> {
  if (counter < 0n) throw new AuthenticatorError(400, "时间计数器无效");
  const keyBytes = decodeBase32(normalizedSecret);
  const counterBytes = new Uint8Array(8);
  let remaining = counter;
  for (let index = 7; index >= 0; index -= 1) {
    counterBytes[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(keyBytes),
    { name: "HMAC", hash: webCryptoHash(algorithm) },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign("HMAC", cryptoKey, toArrayBuffer(counterBytes)),
  );
  const offset = mac[mac.length - 1]! & 0x0f;
  const binary =
    ((mac[offset]! & 0x7f) << 24) |
    ((mac[offset + 1]! & 0xff) << 16) |
    ((mac[offset + 2]! & 0xff) << 8) |
    (mac[offset + 3]! & 0xff);
  const mod = 10 ** digits;
  return String(binary % mod).padStart(digits, "0");
}

/** Computes both current and next-window TOTP codes so UI transitions remain instant at period boundaries. */
export async function computeTotpWindow(
  normalizedSecret: string,
  algorithm: TotpAlgorithm,
  digits: TotpDigits,
  period: number,
  nowMs = Date.now(),
): Promise<{
  code: string;
  nextCode: string;
  validFromMs: number;
  expiresAtMs: number;
}> {
  const periodMs = period * 1000;
  const stepNumber = Math.floor(Math.max(0, nowMs) / periodMs);
  const step = BigInt(stepNumber);
  const [code, nextCode] = await Promise.all([
    generateHotpForCounter(normalizedSecret, step, algorithm, digits),
    generateHotpForCounter(normalizedSecret, step + 1n, algorithm, digits),
  ]);
  const validFromMs = stepNumber * periodMs;
  return {
    code,
    nextCode,
    validFromMs,
    expiresAtMs: validFromMs + periodMs,
  };
}

/** Parses standard otpauth://totp/... URIs shared by Google Authenticator and Microsoft Authenticator. */
export function parseOtpauthUri(uriText: string): ParsedTotpSpec {
  let parsed: URL;
  try {
    parsed = new URL(uriText.trim());
  } catch {
    throw new AuthenticatorError(400, "无效的 otpauth 二维码链接");
  }
  if (parsed.protocol !== "otpauth:") {
    throw new AuthenticatorError(400, "无效的 otpauth 二维码链接");
  }
  const host = parsed.hostname.toLowerCase();
  let rawLabelPath = parsed.pathname;
  // Handle runtimes that treat non-hierarchical schemes differently when parsing host/path.
  if (!host && rawLabelPath.toLowerCase().startsWith("//totp/")) {
    rawLabelPath = rawLabelPath.slice("//totp".length);
  } else if (host === "hotp" || rawLabelPath.toLowerCase().startsWith("//hotp")) {
    throw new AuthenticatorError(400, "暂不支持基于计数器的 HOTP 令牌，仅支持标准基于时间的 TOTP 令牌");
  } else if (host !== "totp") {
    throw new AuthenticatorError(400, "无效的 otpauth 令牌类型，仅支持 TOTP");
  }

  let decodedLabel = "";
  try {
    decodedLabel = decodeURIComponent(rawLabelPath.replace(/^\/+/, "")).trim();
  } catch {
    throw new AuthenticatorError(400, "二维码账号标签编码无效");
  }

  const secretParam = parsed.searchParams.get("secret") ?? "";
  const secret = normalizeBase32Secret(secretParam);
  const explicitIssuer = (parsed.searchParams.get("issuer") ?? "").trim();

  let labelIssuer = "";
  let accountName = decodedLabel;
  const colonIndex = decodedLabel.indexOf(":");
  if (colonIndex >= 0) {
    labelIssuer = decodedLabel.slice(0, colonIndex).trim();
    accountName = decodedLabel.slice(colonIndex + 1).trim();
  }

  const issuer = (explicitIssuer || labelIssuer).slice(0, 80);
  const finalAccountName = (accountName || issuer || "Account").slice(0, 120);
  const algorithm = normalizeAlgorithm(parsed.searchParams.get("algorithm") ?? "SHA1");
  const digits = normalizeDigits(
    parsed.searchParams.has("digits") ? Number(parsed.searchParams.get("digits")) : 6,
  );
  const period = normalizePeriod(
    parsed.searchParams.has("period") ? Number(parsed.searchParams.get("period")) : 30,
  );

  return {
    issuer,
    accountName: finalAccountName,
    secret,
    algorithm,
    digits,
    period,
  };
}

/** Builds a Key-URI-Format-compliant otpauth://totp/... URI readable by both Google and Microsoft Authenticator. */
export function buildOtpauthUri(spec: ParsedTotpSpec): string {
  const safeIssuer = spec.issuer.replace(/:/g, " ").trim();
  const safeAccount = spec.accountName.trim() || "Account";
  const label = safeIssuer ? `${safeIssuer}:${safeAccount}` : safeAccount;
  const params = new URLSearchParams();
  params.set("secret", spec.secret);
  if (safeIssuer) params.set("issuer", safeIssuer);
  params.set("algorithm", spec.algorithm);
  params.set("digits", String(spec.digits));
  params.set("period", String(spec.period));
  return `otpauth://totp/${encodeURIComponent(label)}?${params.toString()}`;
}

/** Masks a Base32 secret so UI cards can distinguish keys without leaking material. */
export function maskTotpSecret(secret: string): string {
  if (secret.length <= 6) return "••••••";
  return `${secret.slice(0, 3)}••••${secret.slice(-3)}`;
}
