import { resolveOutgoingServiceToken } from "@dinqor/worker-runtime";
import type { SmsEnvironment } from "../index.js";
import type { Charge, SmsBilling } from "../interfaces/sms.js";
import { SmsError } from "../services/sms-error.js";

export class PointsMapper implements SmsBilling {
  constructor(private env: SmsEnvironment) {}

  private async deliver(userId: number, { key, amount }: Charge, refund: number | null) {
    const token = await resolveOutgoingServiceToken(
      this.env.CORE_SERVICE_TOKEN,
      this.env.CLUSTER_INTERNAL_SECRET,
      "core",
    );
    const unavailable = new SmsError(503, "账户积分服务暂不可用，请使用原请求编号重试");
    if (!token || !this.env.CORE_SERVICE_URL) throw unavailable;
    const url = new URL("/internal/v1/sms/points", this.env.CORE_SERVICE_URL);
    if (url.protocol !== "https:" && url.hostname !== "127.0.0.1") throw unavailable;
    const request = new Request(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json", "x-dinqor-service-token": token },
      body: JSON.stringify({ userId, key, amount, refund }),
    });
    const response = await (this.env.CORE_SERVICE ? this.env.CORE_SERVICE.fetch(request) : fetch(request)).catch(() => {
      throw unavailable;
    });
    if (response.status === 402 && refund === null) {
      throw new SmsError(402, "接码可用积分不足，新人注册赠送积分不可用于接码，请充值或开通订阅");
    }
    if (!response.ok || ((await response.json()) as { code: number }).code !== 200) throw unavailable;
  }

  async open(user: number, request: string, fingerprint: string, operation: string, amount: number) {
    await this.env.DB.prepare(
      `INSERT INTO sms_charge(key,user_id,request_id,fingerprint,operation,amount)
      VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,request_id) DO NOTHING`,
    )
      .bind("sms:" + crypto.randomUUID(), user, request, fingerprint, operation, amount)
      .run();
    const row = await this.env.DB.prepare("SELECT * FROM sms_charge WHERE user_id=? AND request_id=?")
      .bind(user, request)
      .first<Charge>();
    if (!row || row.fingerprint !== fingerprint || row.amount !== amount)
      throw new SmsError(409, "请求编号已用于其他订单");
    return row;
  }

  async claim(user: number, charge: Charge) {
    if (charge.state !== "NEW") throw new SmsError(409, "接码请求已处理或正在核对");
    await this.deliver(user, charge, null);
    const result = await this.env.DB.prepare("UPDATE sms_charge SET state='CALLING' WHERE key=? AND state='NEW'")
      .bind(charge.key)
      .run();
    if (!result.meta.changes) throw new SmsError(409, "接码请求正在处理");
  }

  async close(user: number, charge: Charge, failed: boolean) {
    const result = await this.env.DB.prepare(`UPDATE sms_charge SET state=?,target=? WHERE key=? AND state='CALLING'`)
      .bind(failed ? "FAILED" : "DONE", failed ? charge.amount : 0, charge.key)
      .run();
    if (!result.meta.changes) throw new SmsError(409, "接码账单状态已变化");
    if (failed) await this.flush(user);
  }

  async recover() {
    // NEW has never called the provider. Close it before compensating a lost Core response.
    await this.env.DB.prepare(
      `UPDATE sms_charge SET state='FAILED', target=amount WHERE state='NEW'
      AND created_at<datetime('now','-15 minutes')`,
    ).run();
    const rows = await this.env.DB.prepare("SELECT * FROM sms_charge WHERE target>sent ORDER BY random() LIMIT 12").all<
      Charge & { user_id: number }
    >();
    for (const row of rows.results ?? []) {
      try {
        await this.refund(row.user_id, row);
      } catch {
        console.error("sms.refund_pending", row.key);
      }
    }
  }

  private async refund(user: number, row: Charge) {
    await this.deliver(user, row, row.target);
    await this.env.DB.prepare("UPDATE sms_charge SET sent=MAX(sent,?) WHERE key=?").bind(row.target, row.key).run();
  }

  async flush(user: number) {
    const rows = await this.env.DB.prepare("SELECT * FROM sms_charge WHERE user_id=? AND target>sent LIMIT 20")
      .bind(user)
      .all<Charge>();
    for (const row of rows.results ?? []) {
      await this.refund(user, row);
    }
  }
}
