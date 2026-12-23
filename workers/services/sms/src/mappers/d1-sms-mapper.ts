import type { D1Binding } from "@dinqor/worker-runtime";
import type { SmsActivationPatch, SmsActivationRecord, SmsRepository } from "../interfaces/sms.js";

interface SmsActivationRow {
  id: string;
  user_id: number;
  service: string;
  country: number;
  phone: string;
  operator: string;
  price: number;
  currency: number;
  verification_type: string;
  subtype: number;
  duration_hours: number | null;
  status: number;
  provider_status: string;
  sms_code: string;
  sms_text: string;
  otp_received_at: string | null;
  can_get_another_sms: number;
  activation_time: string | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

const COLUMN_BY_PATCH_KEY: Record<keyof SmsActivationPatch, string> = {
  phone: "phone",
  operator: "operator",
  price: "price",
  currency: "currency",
  verificationType: "verification_type",
  subtype: "subtype",
  durationHours: "duration_hours",
  status: "status",
  providerStatus: "provider_status",
  smsCode: "sms_code",
  smsText: "sms_text",
  otpReceivedAt: "otp_received_at",
  canGetAnotherSms: "can_get_another_sms",
  activationTime: "activation_time",
  expiresAt: "expires_at",
};

function toRecord(row: SmsActivationRow): SmsActivationRecord {
  return {
    id: row.id,
    userId: Number(row.user_id),
    service: row.service,
    country: Number(row.country),
    phone: row.phone,
    operator: row.operator,
    price: Number(row.price),
    currency: Number(row.currency),
    verificationType: row.verification_type,
    subtype: Number(row.subtype),
    durationHours: row.duration_hours === null ? null : Number(row.duration_hours),
    status: Number(row.status),
    providerStatus: row.provider_status,
    smsCode: row.sms_code,
    smsText: row.sms_text,
    otpReceivedAt: row.otp_received_at,
    canGetAnotherSms: Number(row.can_get_another_sms) === 1,
    activationTime: row.activation_time,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class D1SmsMapper implements SmsRepository {
  private readonly db: D1Binding;

  constructor(db: D1Binding) {
    this.db = db;
  }

  async insert(record: SmsActivationRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO sms_activation (
          id, user_id, service, country, phone, operator, price, currency,
          verification_type, subtype, duration_hours, status, provider_status,
          sms_code, sms_text, otp_received_at, can_get_another_sms,
          activation_time, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        record.id,
        record.userId,
        record.service,
        record.country,
        record.phone,
        record.operator,
        record.price,
        record.currency,
        record.verificationType,
        record.subtype,
        record.durationHours,
        record.status,
        record.providerStatus,
        record.smsCode,
        record.smsText,
        record.otpReceivedAt,
        record.canGetAnotherSms ? 1 : 0,
        record.activationTime,
        record.expiresAt,
        record.createdAt,
        record.updatedAt,
      )
      .run();
  }

  async findById(id: string): Promise<SmsActivationRecord | null> {
    const row = await this.db
      .prepare("SELECT * FROM sms_activation WHERE id = ?")
      .bind(id)
      .first<SmsActivationRow>();
    return row ? toRecord(row) : null;
  }

  async findByUser(
    userId: number,
    options: { status?: number; limit?: number } = {},
  ): Promise<SmsActivationRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const rows = options.status !== undefined
      ? await this.db
          .prepare(
            "SELECT * FROM sms_activation WHERE user_id = ? AND status = ? ORDER BY created_at DESC, id DESC LIMIT ?",
          )
          .bind(userId, options.status, limit)
          .all<SmsActivationRow>()
      : await this.db
          .prepare(
            "SELECT * FROM sms_activation WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?",
          )
          .bind(userId, limit)
          .all<SmsActivationRow>();
    return (rows.results ?? []).map(toRecord);
  }

  async update(id: string, patch: SmsActivationPatch, updatedAt: string): Promise<void> {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    if (entries.length === 0) return;
    const assignments = entries.map(([key]) => `${COLUMN_BY_PATCH_KEY[key as keyof SmsActivationPatch]} = ?`);
    const values = entries.map(([key, value]) =>
      key === "canGetAnotherSms" ? (value ? 1 : 0) : value,
    );
    await this.db
      .prepare(`UPDATE sms_activation SET ${assignments.join(", ")}, updated_at = ? WHERE id = ?`)
      .bind(...values, updatedAt, id)
      .run();
  }

  async replaceId(oldId: string, next: SmsActivationRecord): Promise<void> {
    await this.db
      .prepare(
        `UPDATE sms_activation SET
          id = ?, phone = ?, operator = ?, price = ?, currency = ?, verification_type = ?,
          subtype = ?, duration_hours = ?, status = ?, provider_status = ?,
          sms_code = ?, sms_text = ?, otp_received_at = ?, can_get_another_sms = ?,
          activation_time = ?, expires_at = ?, updated_at = ?
        WHERE id = ?`,
      )
      .bind(
        next.id,
        next.phone,
        next.operator,
        next.price,
        next.currency,
        next.verificationType,
        next.subtype,
        next.durationHours,
        next.status,
        next.providerStatus,
        next.smsCode,
        next.smsText,
        next.otpReceivedAt,
        next.canGetAnotherSms ? 1 : 0,
        next.activationTime,
        next.expiresAt,
        next.updatedAt,
        oldId,
      )
      .run();
  }
}
