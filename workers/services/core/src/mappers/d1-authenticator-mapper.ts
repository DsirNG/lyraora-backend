import type { D1Binding } from "@dinqor/worker-runtime";
import {
  AuthenticatorError,
  type AuthenticatorRepository,
  type StoredAuthenticatorAccount,
  type TotpAlgorithm,
  type TotpDigits,
} from "../interfaces/authenticator-repository.js";

interface RawAuthenticatorRow {
  id: string;
  user_id: number;
  issuer: string;
  account_name: string;
  encrypted_secret: string;
  secret_fingerprint: string;
  algorithm: TotpAlgorithm;
  digits: TotpDigits;
  period: number;
  sort_order: number;
  is_pinned: number;
  created_at: number;
  updated_at: number;
}

const COLUMNS = `
  id,
  user_id,
  issuer,
  account_name,
  encrypted_secret,
  secret_fingerprint,
  algorithm,
  digits,
  period,
  sort_order,
  is_pinned,
  created_at,
  updated_at
`;

function mapRow(row: RawAuthenticatorRow): StoredAuthenticatorAccount {
  return {
    id: String(row.id),
    userId: Number(row.user_id),
    issuer: String(row.issuer ?? ""),
    accountName: String(row.account_name ?? ""),
    encryptedSecret: String(row.encrypted_secret),
    secretFingerprint: String(row.secret_fingerprint),
    algorithm: row.algorithm,
    digits: Number(row.digits) as TotpDigits,
    period: Number(row.period),
    sortOrder: Number(row.sort_order ?? 0),
    isPinned: Number(row.is_pinned) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function isMissingTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:\s*user_authenticator_account/i.test(message);
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed/i.test(message);
}

/** D1 adapter for user-scoped TOTP accounts; every query filters by user_id. */
export class D1AuthenticatorMapper implements AuthenticatorRepository {
  constructor(private readonly db: D1Binding) {}

  async listByUser(userId: number): Promise<StoredAuthenticatorAccount[]> {
    try {
      const result = await this.db
        .prepare(
          `SELECT ${COLUMNS}
             FROM user_authenticator_account
            WHERE user_id = ?
            ORDER BY is_pinned DESC, sort_order ASC, created_at DESC`,
        )
        .bind(userId)
        .all<RawAuthenticatorRow>();
      return (result.results ?? []).map(mapRow);
    } catch (error) {
      if (isMissingTableError(error)) {
        throw new AuthenticatorError(503, "2FA 验证器服务暂不可用，请检查数据库迁移");
      }
      throw error;
    }
  }

  async countByUser(userId: number): Promise<number> {
    try {
      const row = await this.db
        .prepare("SELECT COUNT(*) AS total FROM user_authenticator_account WHERE user_id = ?")
        .bind(userId)
        .first<{ total: number }>();
      return Number(row?.total ?? 0);
    } catch (error) {
      if (isMissingTableError(error)) {
        throw new AuthenticatorError(503, "2FA 验证器服务暂不可用，请检查数据库迁移");
      }
      throw error;
    }
  }

  async findById(userId: number, id: string): Promise<StoredAuthenticatorAccount | null> {
    try {
      const row = await this.db
        .prepare(`SELECT ${COLUMNS} FROM user_authenticator_account WHERE user_id = ? AND id = ?`)
        .bind(userId, id)
        .first<RawAuthenticatorRow>();
      return row ? mapRow(row) : null;
    } catch (error) {
      if (isMissingTableError(error)) {
        throw new AuthenticatorError(503, "2FA 验证器服务暂不可用，请检查数据库迁移");
      }
      throw error;
    }
  }

  async findByFingerprint(
    userId: number,
    secretFingerprint: string,
  ): Promise<StoredAuthenticatorAccount | null> {
    try {
      const row = await this.db
        .prepare(
          `SELECT ${COLUMNS}
             FROM user_authenticator_account
            WHERE user_id = ? AND secret_fingerprint = ?`,
        )
        .bind(userId, secretFingerprint)
        .first<RawAuthenticatorRow>();
      return row ? mapRow(row) : null;
    } catch (error) {
      if (isMissingTableError(error)) {
        throw new AuthenticatorError(503, "2FA 验证器服务暂不可用，请检查数据库迁移");
      }
      throw error;
    }
  }

  async insert(account: StoredAuthenticatorAccount): Promise<"inserted" | "duplicate"> {
    try {
      const inserted = await this.db
        .prepare(
          `INSERT INTO user_authenticator_account (
             id, user_id, issuer, account_name, encrypted_secret, secret_fingerprint,
             algorithm, digits, period, sort_order, is_pinned, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT DO NOTHING
           RETURNING id`,
        )
        .bind(
          account.id,
          account.userId,
          account.issuer,
          account.accountName,
          account.encryptedSecret,
          account.secretFingerprint,
          account.algorithm,
          account.digits,
          account.period,
          account.sortOrder,
          account.isPinned ? 1 : 0,
          account.createdAt,
          account.updatedAt,
        )
        .first<{ id: string }>();
      return inserted ? "inserted" : "duplicate";
    } catch (error) {
      if (isMissingTableError(error)) {
        throw new AuthenticatorError(503, "2FA 验证器服务暂不可用，请检查数据库迁移");
      }
      if (isUniqueConstraintError(error)) return "duplicate";
      throw error;
    }
  }

  async update(
    account: StoredAuthenticatorAccount,
  ): Promise<"updated" | "not_found" | "duplicate"> {
    try {
      const updated = await this.db
        .prepare(
          `UPDATE user_authenticator_account
              SET issuer = ?,
                  account_name = ?,
                  encrypted_secret = ?,
                  secret_fingerprint = ?,
                  algorithm = ?,
                  digits = ?,
                  period = ?,
                  sort_order = ?,
                  is_pinned = ?,
                  updated_at = ?
            WHERE user_id = ? AND id = ?
            RETURNING id`,
        )
        .bind(
          account.issuer,
          account.accountName,
          account.encryptedSecret,
          account.secretFingerprint,
          account.algorithm,
          account.digits,
          account.period,
          account.sortOrder,
          account.isPinned ? 1 : 0,
          account.updatedAt,
          account.userId,
          account.id,
        )
        .first<{ id: string }>();
      return updated ? "updated" : "not_found";
    } catch (error) {
      if (isMissingTableError(error)) {
        throw new AuthenticatorError(503, "2FA 验证器服务暂不可用，请检查数据库迁移");
      }
      if (isUniqueConstraintError(error)) return "duplicate";
      throw error;
    }
  }

  async deleteById(userId: number, id: string): Promise<boolean> {
    try {
      const deleted = await this.db
        .prepare(
          "DELETE FROM user_authenticator_account WHERE user_id = ? AND id = ? RETURNING id",
        )
        .bind(userId, id)
        .first<{ id: string }>();
      return Boolean(deleted);
    } catch (error) {
      if (isMissingTableError(error)) {
        throw new AuthenticatorError(503, "2FA 验证器服务暂不可用，请检查数据库迁移");
      }
      throw error;
    }
  }
}
