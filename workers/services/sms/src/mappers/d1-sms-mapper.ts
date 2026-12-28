import type { D1Binding } from "@dinqor/worker-runtime";
import { SmsError } from "../services/sms-error.js";
import type {
  Charge,
  SmsActivationPatch,
  SmsActivationRecord,
  SmsProviderName,
  SmsRepository,
} from "../interfaces/sms.js";

interface SmsActivationRow {
  id: string;
  user_id: number;
  provider: string;
  service: string;
  country: number;
  phone: string;
  operator: string;
  cost_milli: number | null;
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
    provider: row.provider === "bee" ? "bee" : "herosms",
    service: row.service,
    country: Number(row.country),
    phone: String(row.phone ?? "").trim().replace(/\.0+$/, ""),
    operator: row.operator,
    costMilli: row.cost_milli ?? undefined,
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

  async restart(record: SmsActivationRecord, charge: Charge) {
    const result = await this.db.batch([
      this.db
        .prepare(
          `UPDATE sms_activation SET renewal_key=?,cost_milli=?,credited=0,status=4,
        sms_code='',sms_text='',otp_received_at=NULL,next_check=NULL,updated_at=?
        WHERE user_id=? AND id=? AND status=? AND updated_at=?`,
        )
        .bind(
          charge.key,
          charge.amount,
          new Date().toISOString(),
          record.userId,
          record.id,
          record.status,
          record.updatedAt,
        ),
      this.db
        .prepare(
          `UPDATE sms_charge SET state='DONE' WHERE key=? AND state='CALLING'
        AND EXISTS(SELECT 1 FROM sms_activation WHERE id=? AND renewal_key=?)`,
        )
        .bind(charge.key, record.id, charge.key),
    ]);
    if (
      !result[1]?.success ||
      !(await this.db.prepare("SELECT 1 FROM sms_charge WHERE key=? AND state='DONE'").bind(charge.key).first())
    )
      throw new SmsError(409, "接码账单状态已变化");
  }

  async pending() {
    const rows = await this.db
      .prepare(
        `SELECT user_id,id FROM sms_activation WHERE COALESCE(renewal_key,charge_key) IS NOT NULL
      AND status NOT IN (6,8,10) AND (next_check IS NULL OR next_check<=CURRENT_TIMESTAMP)
      ORDER BY next_check LIMIT 12`,
      )
      .all<{ user_id: number; id: string }>();
    for (const row of rows.results ?? []) {
      await this.db
        .prepare(`UPDATE sms_activation SET next_check=CASE
          WHEN datetime(expires_at)>CURRENT_TIMESTAMP THEN min(datetime(expires_at),datetime('now','+15 minutes'))
          ELSE datetime('now','+5 minutes') END WHERE id=?`)
        .bind(row.id)
        .run();
    }
    return rows.results ?? [];
  }

  async purchased(key: string, user: number) {
    const rows = await this.db
      .prepare("SELECT * FROM sms_activation WHERE charge_key=? AND user_id=? ORDER BY rowid")
      .bind(key, user)
      .all<SmsActivationRow>();
    return (rows.results ?? []).map(toRecord);
  }

  async completePurchase(records: SmsActivationRecord[], key: string, difference: number) {
    await this.db.batch([
      ...records.map((record) => this.insert(record, key)),
      this.db
        .prepare("UPDATE sms_charge SET state='DONE',target=? WHERE key=? AND state='CALLING'")
        .bind(difference, key),
    ]);
  }

  private insert(record: SmsActivationRecord, key: string) {
    return this.db
      .prepare(
        `INSERT INTO sms_activation (
          id, user_id, provider, service, country, phone, operator, price, currency,
          verification_type, subtype, duration_hours, status, provider_status,
          sms_code, sms_text, otp_received_at, can_get_another_sms,
          charge_key, cost_milli, activation_time, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        record.id,
        record.userId,
        record.provider,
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
        key,
        record.costMilli ?? null,
        record.activationTime,
        record.expiresAt,
        record.createdAt,
        record.updatedAt,
      );
  }

  async findById(id: string): Promise<SmsActivationRecord | null> {
    const row = await this.db.prepare("SELECT * FROM sms_activation WHERE id = ?").bind(id).first<SmsActivationRow>();
    return row ? toRecord(row) : null;
  }

  async findByUser(
    userId: number,
    options: { status?: number; limit?: number; provider?: SmsProviderName } = {},
  ): Promise<SmsActivationRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    const conditions = ["user_id = ?"];
    const bindings: (string | number)[] = [userId];
    if (options.status !== undefined) {
      conditions.push("status = ?");
      bindings.push(options.status);
    }
    if (options.provider !== undefined) {
      conditions.push("provider = ?");
      bindings.push(options.provider);
    }
    bindings.push(limit);
    const rows = await this.db
      .prepare(
        `SELECT * FROM sms_activation WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .bind(...bindings)
      .all<SmsActivationRow>();
    return (rows.results ?? []).map(toRecord);
  }

  async update(id: string, patch: SmsActivationPatch, updatedAt: string): Promise<void> {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    if (entries.length === 0) return;
    const assignments = entries.map(([key]) => `${COLUMN_BY_PATCH_KEY[key as keyof SmsActivationPatch]} = ?`);
    const values = entries.map(([key, value]) => (key === "canGetAnotherSms" ? (value ? 1 : 0) : value));
    const guard =
      patch.status === undefined
        ? ""
        : patch.status === 3
          ? " AND (status NOT IN (6,8,10) OR (status=6 AND otp_received_at IS NOT NULL) OR status=?)"
          : " AND (status NOT IN (6,8,10) OR status=?)";
    const result = await this.db
      .prepare(`UPDATE sms_activation SET ${assignments.join(", ")}, updated_at = ? WHERE id = ?${guard}`)
      .bind(...values, updatedAt, id, ...(patch.status === undefined ? [] : [patch.status]))
      .run();
    if (!result.meta.changes) throw new SmsError(409, "接码账单状态已变化");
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
