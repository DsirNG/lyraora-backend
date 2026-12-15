import type { D1Binding, AdminReportQuery } from "@dinqor/worker-runtime";
import type { AdminReportRepository } from "../interfaces/admin-report-repository.js";
/** Returns operational metadata only; private messages, task bodies and provider payloads are never selected. */
export class D1AdminReportMapper implements AdminReportRepository {
  constructor(private readonly db: D1Binding) {}
  async report(q: AdminReportQuery): Promise<Record<string, unknown>> {
    const filter = q.userId === null ? "" : " AND user_id=?";
    const args = [q.start, q.end, ...(q.userId === null ? [] : [q.userId])];
    const orders = `SELECT out_trade_no AS id,user_id AS userId,'wechat' AS kind,goods_price*quantity AS amountCents,status,created_at AS createdAt FROM virtual_pay_order WHERE created_at>=? AND created_at<?${filter}
      UNION ALL SELECT out_trade_no AS id,user_id AS userId,'alipay' AS kind,price_cents AS amountCents,status,created_at AS createdAt FROM alipay_web_order WHERE environment='production' AND created_at>=? AND created_at<?${filter}`;
    const results = await this.db.batch([
      this.db
        .prepare(
          `SELECT COUNT(*) AS orders,COALESCE(SUM(CASE WHEN status IN ('PAID','DELIVERED','REFUND_PENDING','REFUNDED') THEN amountCents ELSE 0 END),0) AS paidCents,SUM(status='REFUNDED') AS refundedOrders,SUM(status='PENDING') AS pendingOrders FROM (${orders})`,
        )
        .bind(...args, ...args),
      this.db
        .prepare(
          `SELECT * FROM (${orders}) ORDER BY createdAt DESC,id DESC LIMIT ? OFFSET ?`,
        )
        .bind(...args, ...args, q.size, q.offset),
      this.db
        .prepare(
          `SELECT kind,COUNT(*) AS calls,SUM(status='REFUNDED') AS refunded FROM (${orders}) GROUP BY kind`,
        )
        .bind(...args, ...args),
    ]);
    return {
      summary: Object.fromEntries(
        Object.entries(results[0].results?.[0] ?? {}).map(([key, value]) => [
          key,
          Number(value ?? 0),
        ]),
      ),
      records: results[1].results ?? [],
      breakdown: results[2].results ?? [],
      total: Number(results[0].results?.[0]?.orders ?? 0),
    };
  }
}
