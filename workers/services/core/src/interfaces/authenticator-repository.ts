export type TotpAlgorithm = "SHA1" | "SHA256" | "SHA512";
export type TotpDigits = 6 | 7 | 8;

/** Durable D1 representation of an encrypted TOTP credential owned by one user. */
export interface StoredAuthenticatorAccount {
  id: string;
  userId: number;
  issuer: string;
  accountName: string;
  encryptedSecret: string;
  secretFingerprint: string;
  algorithm: TotpAlgorithm;
  digits: TotpDigits;
  period: number;
  sortOrder: number;
  isPinned: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Public view returned to the authenticated owner without exposing the raw Base32 secret. */
export interface AuthenticatorAccountView {
  id: string;
  issuer: string;
  accountName: string;
  code: string;
  nextCode: string;
  secretHint: string;
  algorithm: TotpAlgorithm;
  digits: TotpDigits;
  period: number;
  validFromMs: number;
  expiresAtMs: number;
  sortOrder: number;
  isPinned: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Explicit export payload returned only when the owner requests QR backup or secret inspection. */
export interface AuthenticatorExportView {
  id: string;
  issuer: string;
  accountName: string;
  secret: string;
  algorithm: TotpAlgorithm;
  digits: TotpDigits;
  period: number;
  otpauthUri: string;
}

export interface CreateAuthenticatorInput {
  otpauthUri?: string;
  issuer?: string;
  accountName?: string;
  secret?: string;
  algorithm?: string;
  digits?: number;
  period?: number;
  isPinned?: boolean;
}

export interface UpdateAuthenticatorInput {
  issuer?: string;
  accountName?: string;
  secret?: string;
  algorithm?: string;
  digits?: number;
  period?: number;
  isPinned?: boolean;
  sortOrder?: number;
}

/** Authenticated encryption and keyed deduplication port for TOTP secrets. */
export interface AuthenticatorCipher {
  encrypt(userId: number, recordId: string, base32Secret: string): Promise<string>;
  decrypt(userId: number, recordId: string, ciphertext: string): Promise<string>;
  fingerprint(
    userId: number,
    base32Secret: string,
    algorithm: TotpAlgorithm,
    digits: TotpDigits,
    period: number,
  ): Promise<string>;
}

/** User-scoped persistence port for TOTP accounts in Core D1. */
export interface AuthenticatorRepository {
  listByUser(userId: number): Promise<StoredAuthenticatorAccount[]>;
  countByUser(userId: number): Promise<number>;
  findById(userId: number, id: string): Promise<StoredAuthenticatorAccount | null>;
  findByFingerprint(userId: number, secretFingerprint: string): Promise<StoredAuthenticatorAccount | null>;
  insert(account: StoredAuthenticatorAccount): Promise<"inserted" | "duplicate">;
  update(account: StoredAuthenticatorAccount): Promise<"updated" | "not_found" | "duplicate">;
  deleteById(userId: number, id: string): Promise<boolean>;
}

export class AuthenticatorError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "AuthenticatorError";
  }
}
