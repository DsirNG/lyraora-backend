import { deriveMasterSubkey, type D1Binding } from "@dinqor/worker-runtime";
import type {
  CloudflareAccountRecord,
  CloudflareAccountSnapshot,
  CloudflareAccountStatus,
  CloudflarePlanTier,
} from "../interfaces/cloudflare-account.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function decodeBase64(value: string): Uint8Array | null {
  try {
    const bin = atob(value.trim());
    return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function resolveAesKey(env: {
  MASTER_ENCRYPTION_KEY?: string;
  RUNTIME_SETTINGS_ENCRYPTION_KEY?: string;
}): Promise<CryptoKey> {
  const derived = await deriveMasterSubkey(env.MASTER_ENCRYPTION_KEY, "cloudflare-accounts");
  const keyB64 = derived || env.RUNTIME_SETTINGS_ENCRYPTION_KEY;
  const raw = keyB64 ? decodeBase64(keyB64) : null;
  if (!raw || raw.byteLength !== 32) {
    throw new Error("未配置 32 字节加密主密钥，无法安全存储 Cloudflare Token");
  }
  const buf = new Uint8Array(raw.byteLength);
  buf.set(raw);
  return crypto.subtle.importKey("raw", buf.buffer as ArrayBuffer, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encryptCloudflareToken(
  plaintext: string,
  env: { MASTER_ENCRYPTION_KEY?: string; RUNTIME_SETTINGS_ENCRYPTION_KEY?: string },
): Promise<string> {
  const key = await resolveAesKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    encoder.encode(plaintext),
  );
  return `v1:${encodeBase64(iv)}:${encodeBase64(new Uint8Array(encrypted))}`;
}

export async function decryptCloudflareToken(
  ciphertext: string,
  env: { MASTER_ENCRYPTION_KEY?: string; RUNTIME_SETTINGS_ENCRYPTION_KEY?: string },
): Promise<string> {
  const parts = ciphertext.split(":");
  if (parts.length !== 3 || parts[0] !== "v1") {
    throw new Error("Cloudflare Token 密文格式无效");
  }
  const iv = decodeBase64(parts[1]);
  const data = decodeBase64(parts[2]);
  if (!iv || !data || iv.byteLength !== 12) {
    throw new Error("Cloudflare Token 密文损坏");
  }
  const key = await resolveAesKey(env);
  const ivBuf = new Uint8Array(iv.byteLength);
  ivBuf.set(iv);
  const dataBuf = new Uint8Array(data.byteLength);
  dataBuf.set(data);
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: ivBuf },
    key,
    dataBuf.buffer as ArrayBuffer,
  );
  return decoder.decode(decrypted);
}

interface RawRow {
  id: string;
  label: string;
  account_id: string;
  account_name: string;
  account_email: string;
  plan_tier: string;
  api_token_encrypted: string;
  status: string;
  last_synced_at: string | null;
  last_error: string | null;
  last_snapshot_json: string | null;
  created_at: string;
  updated_at: string;
}

function parseSnapshot(raw: string | null): CloudflareAccountSnapshot | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as CloudflareAccountSnapshot)
      : null;
  } catch {
    return null;
  }
}

function toRecord(row: RawRow): CloudflareAccountRecord {
  return {
    id: row.id,
    label: row.label,
    accountId: row.account_id,
    accountName: row.account_name,
    accountEmail: row.account_email,
    planTier: row.plan_tier === "paid" ? "paid" : "free",
    status: (["ready", "degraded", "error", "pending"].includes(row.status)
      ? row.status
      : "pending") as CloudflareAccountStatus,
    hasToken: Boolean(row.api_token_encrypted),
    lastSyncedAt: row.last_synced_at,
    lastError: row.last_error,
    snapshot: parseSnapshot(row.last_snapshot_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class D1CloudflareAccountMapper {
  constructor(private readonly db: D1Binding) {}

  async list(): Promise<CloudflareAccountRecord[]> {
    const res = await this.db
      .prepare(
        `SELECT id, label, account_id, account_name, account_email, plan_tier,
                api_token_encrypted, status, last_synced_at, last_error,
                last_snapshot_json, created_at, updated_at
         FROM admin_cloudflare_accounts
         ORDER BY created_at ASC`,
      )
      .all<RawRow>();
    return (res.results ?? []).map(toRecord);
  }

  async findWithSecret(id: string): Promise<{
    record: CloudflareAccountRecord;
    encryptedToken: string;
  } | null> {
    const row = await this.db
      .prepare(
        `SELECT id, label, account_id, account_name, account_email, plan_tier,
                api_token_encrypted, status, last_synced_at, last_error,
                last_snapshot_json, created_at, updated_at
         FROM admin_cloudflare_accounts
         WHERE id = ?`,
      )
      .bind(id)
      .first<RawRow>();
    if (!row) return null;
    return { record: toRecord(row), encryptedToken: row.api_token_encrypted };
  }

  async findByAccountId(accountId: string): Promise<CloudflareAccountRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT id, label, account_id, account_name, account_email, plan_tier,
                api_token_encrypted, status, last_synced_at, last_error,
                last_snapshot_json, created_at, updated_at
         FROM admin_cloudflare_accounts
         WHERE account_id = ?`,
      )
      .bind(accountId)
      .first<RawRow>();
    return row ? toRecord(row) : null;
  }

  async create(entry: {
    id: string;
    label: string;
    accountId: string;
    accountName: string;
    accountEmail: string;
    planTier: CloudflarePlanTier;
    encryptedToken: string;
    status: CloudflareAccountStatus;
    lastSyncedAt: string | null;
    lastError: string | null;
    snapshot: CloudflareAccountSnapshot | null;
    now: string;
    actor: number;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO admin_cloudflare_accounts (
          id, label, account_id, account_name, account_email, plan_tier,
          api_token_encrypted, status, last_synced_at, last_error,
          last_snapshot_json, created_at, updated_at, updated_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        entry.id,
        entry.label,
        entry.accountId,
        entry.accountName,
        entry.accountEmail,
        entry.planTier,
        entry.encryptedToken,
        entry.status,
        entry.lastSyncedAt,
        entry.lastError,
        entry.snapshot ? JSON.stringify(entry.snapshot) : null,
        entry.now,
        entry.now,
        entry.actor,
      )
      .run();
  }

  async updateMetadata(entry: {
    id: string;
    label: string;
    accountEmail: string;
    planTier: CloudflarePlanTier;
    encryptedToken?: string;
    now: string;
    actor: number;
  }): Promise<void> {
    if (entry.encryptedToken) {
      await this.db
        .prepare(
          `UPDATE admin_cloudflare_accounts
           SET label = ?, account_email = ?, plan_tier = ?,
               api_token_encrypted = ?, updated_at = ?, updated_by = ?
           WHERE id = ?`,
        )
        .bind(
          entry.label,
          entry.accountEmail,
          entry.planTier,
          entry.encryptedToken,
          entry.now,
          entry.actor,
          entry.id,
        )
        .run();
    } else {
      await this.db
        .prepare(
          `UPDATE admin_cloudflare_accounts
           SET label = ?, account_email = ?, plan_tier = ?,
               updated_at = ?, updated_by = ?
           WHERE id = ?`,
        )
        .bind(
          entry.label,
          entry.accountEmail,
          entry.planTier,
          entry.now,
          entry.actor,
          entry.id,
        )
        .run();
    }
  }

  async saveSyncResult(entry: {
    id: string;
    accountName: string;
    status: CloudflareAccountStatus;
    lastSyncedAt: string | null;
    lastError: string | null;
    snapshot: CloudflareAccountSnapshot | null;
    now: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `UPDATE admin_cloudflare_accounts
         SET account_name = ?, status = ?, last_synced_at = ?,
             last_error = ?, last_snapshot_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        entry.accountName,
        entry.status,
        entry.lastSyncedAt,
        entry.lastError,
        entry.snapshot ? JSON.stringify(entry.snapshot) : null,
        entry.now,
        entry.id,
      )
      .run();
  }

  async remove(id: string): Promise<void> {
    await this.db
      .prepare("DELETE FROM admin_cloudflare_accounts WHERE id = ?")
      .bind(id)
      .run();
  }
}
