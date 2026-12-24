import type { D1Binding } from "@dinqor/worker-runtime";
import { pointsExpiryStatements } from "./points-expiry.js";
import type {
  AdminOperationsRepository,
  OperationsQuery,
} from "../interfaces/admin-operations-repository.js";
// Refund holds, expiry and credits are accounting movements, not product consumption.
const CONSUMPTION =
  "biz_type NOT IN ('grant','admin-deduct','merge-credit','merge-debit','subscription-grant','points-purchase','subscription-expire','refund-hold','refund-release')";
export class D1AdminOperationsMapper implements AdminOperationsRepository {
  constructor(private readonly db: D1Binding) {}
  async overview(q: OperationsQuery) {
    const results = await this.db.batch([
      this.db
        .prepare(
          `SELECT COUNT(*) AS totalUsers, SUM(status=0) AS bannedUsers,
        SUM(created_at>=? AND created_at<?) AS newUsers,
        SUM(tier<>'FREE' AND (tier_expires_at IS NULL OR julianday(tier_expires_at)>julianday('now'))) AS subscribers FROM sys_user`,
        )
        .bind(q.start, q.end),
      this.db
        .prepare(
          `SELECT COUNT(*) AS calls, COUNT(DISTINCT user_id) AS billedUsers,
        COALESCE(SUM(amount),0) AS consumedMilli, COALESCE(SUM(input_tokens),0) AS inputTokens,
        COALESCE(SUM(output_tokens),0) AS outputTokens, COALESCE(SUM(cached_tokens),0) AS cachedTokens
        FROM points_ledger WHERE ${CONSUMPTION} AND created_at>=? AND created_at<?`,
        )
        .bind(q.start, q.end),
      this.db
        .prepare(
          `SELECT substr(created_at,1,10) AS day, COUNT(*) AS registrations FROM sys_user
        WHERE created_at>=? AND created_at<? GROUP BY day ORDER BY day`,
        )
        .bind(q.start, q.end),
      this.db
        .prepare(
          `SELECT substr(created_at,1,10) AS day,COUNT(*) AS calls,COUNT(DISTINCT user_id) AS billedUsers,
        SUM(amount) AS consumedMilli FROM points_ledger WHERE ${CONSUMPTION} AND created_at>=? AND created_at<? GROUP BY day ORDER BY day`,
        )
        .bind(q.start, q.end),
      this.db
        .prepare(
          `SELECT biz_type AS feature,COUNT(*) AS calls,SUM(amount) AS consumedMilli FROM points_ledger
        WHERE ${CONSUMPTION} AND created_at>=? AND created_at<? GROUP BY biz_type ORDER BY consumedMilli DESC LIMIT 20`,
        )
        .bind(q.start, q.end),
      this.db.prepare(
        `SELECT id,username,nickname,created_at AS createdAt FROM sys_user ORDER BY created_at DESC,id DESC LIMIT 8`,
      ),
      this.db.prepare(
        `SELECT COALESCE(SUM(balance),0) AS balanceMilli,SUM(balance<1000) AS lowBalanceUsers FROM available_points`,
      ),
      this.db.prepare(
        `SELECT CASE WHEN tier_expires_at IS NOT NULL AND julianday(tier_expires_at)<=julianday('now') THEN 'FREE' ELSE tier END AS tier,COUNT(*) AS users FROM sys_user GROUP BY 1`,
      ),
    ]);
    const rows = (i: number) => results[i]?.results ?? [];
    const numeric = { ...rows(0)[0], ...rows(1)[0], ...rows(6)[0] };
    for (const key of Object.keys(numeric))
      numeric[key] = Number(numeric[key] ?? 0);
    return {
      ...numeric,
      registrations: rows(2),
      usage: rows(3),
      features: rows(4),
      latestUsers: rows(5),
      tiers: rows(7),
    };
  }
  async ledger(q: OperationsQuery) {
    const filter = q.userId === null ? "" : " AND l.user_id=?";
    const args: (string | number)[] = [
      q.start,
      q.end,
      ...(q.userId === null ? [] : [q.userId]),
    ];
    const results = await this.db.batch([
      this.db
        .prepare(
          `SELECT l.id,l.user_id AS userId,u.username,l.biz_type AS bizType,l.amount,l.balance_delta AS balanceDelta,
        l.balance_after AS balanceAfter,l.model,l.input_tokens AS inputTokens,l.output_tokens AS outputTokens,
        l.created_at AS createdAt,l.remark FROM points_ledger l LEFT JOIN sys_user u ON u.id=l.user_id
        WHERE l.created_at>=? AND l.created_at<?${filter} ORDER BY l.id DESC LIMIT ? OFFSET ?`,
        )
        .bind(...args, q.size, (q.page - 1) * q.size),
      this.db
        .prepare(
          `SELECT COUNT(*) AS total FROM points_ledger l WHERE l.created_at>=? AND l.created_at<?${filter}`,
        )
        .bind(...args),
    ]);
    return {
      records: results[0].results ?? [],
      total: Number(results[1].results?.[0]?.total ?? 0),
    };
  }
  async user(userId: number) {
    const row = await this.db
      .prepare(
        `SELECT u.id,u.username,u.nickname,u.email,u.role,u.status,u.created_at AS createdAt,
      (u.openid IS NOT NULL AND u.openid <> '') AS wechatBound,
      (u.phone_hash IS NOT NULL AND u.phone_hash <> '') AS phoneBound,
      u.phone_masked AS phoneMasked,
      CASE WHEN u.tier_expires_at IS NOT NULL AND julianday(u.tier_expires_at)<=julianday('now') THEN 'FREE' ELSE u.tier END AS tier,
      u.tier_expires_at AS tierExpiresAt,COALESCE(p.balance,0) AS balanceMilli,
      COALESCE(p.subscription_balance,0) AS subscriptionMilli,COALESCE(p.permanent_balance,0) AS permanentMilli,
      COALESCE(s.sms_balance,0) AS smsEligibleMilli,p.next_expiry AS nextExpiry,
      (SELECT MAX(created_at) FROM points_ledger WHERE user_id=u.id AND ${CONSUMPTION}) AS lastBilledAt
      FROM sys_user u LEFT JOIN available_points p ON p.user_id=u.id LEFT JOIN sms_available_points s ON s.user_id=u.id WHERE u.id=?`,
      )
      .bind(userId)
      .first<Record<string, unknown>>();
    if (!row) return null;
    return {
      ...row,
      wechatBound: Boolean(row.wechatBound),
      phoneBound: Boolean(row.phoneBound),
    };
  }
  async grant(
    operatorId: number,
    userId: number,
    amount: number,
    key: string,
    reason: string,
    direction: "grant" | "deduct" = "grant",
  ): Promise<"saved" | "conflict" | "insufficient"> {
    const bizKey = `admin:${operatorId}:${key}`;
    const kind = direction === "grant" ? "grant" : "admin-deduct";
    const delta = direction === "grant" ? amount : -amount;
    // Unique ledger identity and the existing balance trigger make retries and concurrent grants atomic.
    await this.db.batch([
      ...pointsExpiryStatements(this.db, userId),
      this.db
        .prepare(
          `INSERT INTO sys_user_points(user_id,balance) SELECT id,0 FROM sys_user WHERE id=? ON CONFLICT(user_id) DO NOTHING`,
        )
        .bind(userId),
      this.db
        .prepare(
          `INSERT INTO points_ledger(user_id,biz_type,biz_key,biz_ref,amount,balance_after,balance_delta,remark)
        SELECT user_id,?,?,?,?,balance+?,?,? FROM sys_user_points WHERE user_id=? AND (? > 0 OR balance >= ?)
        AND NOT EXISTS(SELECT 1 FROM points_ledger WHERE biz_type IN ('grant','admin-deduct') AND biz_key=?)
        ON CONFLICT(biz_type,biz_key) DO NOTHING`,
        )
        .bind(
          kind,
          bizKey,
          `admin:${operatorId}`,
          amount,
          delta,
          delta,
          reason,
          userId,
          delta,
          amount,
          bizKey,
        ),
    ]);
    const existing = await this.db
      .prepare(
        `SELECT user_id AS userId,amount,remark,biz_type AS kind FROM points_ledger WHERE biz_type IN ('grant','admin-deduct') AND biz_key=?`,
      )
      .bind(bizKey)
      .first<{ userId: number; amount: number; remark: string; kind: string }>();
    if (!existing) return "insufficient";
    return existing.kind === kind && existing.userId === userId &&
      existing.amount === amount &&
      existing.remark === reason
      ? "saved"
      : "conflict";
  }
  async grantSubscription(
    operatorId: number,
    userId: number,
    tier: "PLUS" | "PRO" | "ULTRA",
    durationDays: number,
    key: string,
    reason: string,
  ): Promise<"saved" | "conflict"> {
    const bizKey = `admin:${operatorId}:${key}`;
    await this.db
      .prepare(
        `INSERT INTO admin_subscription_grant(biz_key, operator_id, user_id, tier, duration_days, reason)
         SELECT ?, ?, id, ?, ?, ? FROM sys_user WHERE id = ?
         ON CONFLICT(biz_key) DO NOTHING`,
      )
      .bind(bizKey, operatorId, tier, durationDays, reason, userId)
      .run();
    const existing = await this.db
      .prepare(
        `SELECT user_id AS userId, tier, duration_days AS durationDays, reason FROM admin_subscription_grant WHERE biz_key = ?`,
      )
      .bind(bizKey)
      .first<{ userId: number; tier: string; durationDays: number; reason: string }>();
    if (!existing) return "conflict";
    return existing.userId === userId &&
      existing.tier === tier &&
      existing.durationDays === durationDays &&
      existing.reason === reason
      ? "saved"
      : "conflict";
  }
}
