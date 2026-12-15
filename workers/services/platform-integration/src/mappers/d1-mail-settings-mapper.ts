import type { D1Binding } from "@dinqor/worker-runtime";
import type {
  MailSettings,
  MailSettingsRepository,
} from "../interfaces/mail-settings-repository.js";
export class D1MailSettingsMapper implements MailSettingsRepository {
  constructor(private readonly db: D1Binding) {}
  async find(): Promise<MailSettings | null> {
    const row = await this.db
      .prepare(
        `SELECT enabled,sender,encrypted_api_key AS encryptedApiKey,updated_by AS updatedBy,updated_at AS updatedAt FROM admin_mail_settings WHERE id=1`,
      )
      .first<MailSettings>();
    return row ? { ...row, enabled: Boolean(row.enabled) } : null;
  }
  async save(row: MailSettings) {
    await this.db
      .prepare(
        `INSERT INTO admin_mail_settings(id,enabled,sender,encrypted_api_key,updated_by,updated_at) VALUES(1,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,sender=excluded.sender,encrypted_api_key=excluded.encrypted_api_key,updated_by=excluded.updated_by,updated_at=excluded.updated_at`,
      )
      .bind(
        row.enabled ? 1 : 0,
        row.sender,
        row.encryptedApiKey,
        row.updatedBy,
        row.updatedAt,
      )
      .run();
  }
  async logs(start: string, end: string, size: number, offset: number) {
    const rows = await this.db.batch([
      this.db
        .prepare(
          `SELECT id,kind,recipient_hint AS recipientHint,status,http_status AS httpStatus,created_at AS createdAt,completed_at AS completedAt FROM mail_delivery_log WHERE created_at>=? AND created_at<? ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`,
        )
        .bind(start, end, size, offset),
      this.db
        .prepare(
          `SELECT COUNT(*) AS total FROM mail_delivery_log WHERE created_at>=? AND created_at<?`,
        )
        .bind(start, end),
    ]);
    return {
      records: rows[0].results ?? [],
      total: Number(rows[1].results?.[0]?.total ?? 0),
    };
  }
  async start(id: string, kind: string, hint: string) {
    await this.db
      .prepare(
        `INSERT INTO mail_delivery_log(id,kind,recipient_hint,status,created_at) VALUES(?,?,?,'PENDING',?)`,
      )
      .bind(id, kind, hint, new Date().toISOString())
      .run();
  }
  async finish(
    id: string,
    status: "ACCEPTED" | "FAILED" | "UNKNOWN",
    httpStatus: number | null,
  ) {
    await this.db
      .prepare(
        `UPDATE mail_delivery_log SET status=?,http_status=?,completed_at=? WHERE id=? AND status='PENDING'`,
      )
      .bind(status, httpStatus, new Date().toISOString(), id)
      .run();
  }
}
