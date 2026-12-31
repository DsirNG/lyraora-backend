import type { D1Binding } from "@dinqor/worker-runtime";
import type {
  CursorEntitlement,
  CursorPurchaseOutcome,
  CursorTheme,
  CursorThemeRepository,
  CursorTier,
  MonthlyTierClaimSummary,
} from "../interfaces/cursor-themes.js";
import { pointsExpiryStatements } from "./points-expiry.js";

interface Row { payload: string; revision: number; updated_at: number }
interface EntitlementRow {
  user_id: number;
  theme_id: string;
  source: CursorEntitlement["source"];
  required_tier: CursorTier;
  paid_milli_points: number;
  claimed_month: string;
  created_at: number;
}

function map(row: Row): CursorTheme {
  const parsed = JSON.parse(row.payload) as Partial<CursorTheme>;
  return {
    ...parsed,
    requiredTier: parsed.requiredTier === "PLUS" || parsed.requiredTier === "PRO" || parsed.requiredTier === "ULTRA" ? parsed.requiredTier : "FREE",
    pricePoints: typeof parsed.pricePoints === "number" && Number.isFinite(parsed.pricePoints) && parsed.pricePoints > 0 ? parsed.pricePoints : 0,
    freeClaimEnabled: parsed.freeClaimEnabled === true,
    freeClaimStartAt: typeof parsed.freeClaimStartAt === "number" && Number.isFinite(parsed.freeClaimStartAt) ? parsed.freeClaimStartAt : null,
    freeClaimEndAt: typeof parsed.freeClaimEndAt === "number" && Number.isFinite(parsed.freeClaimEndAt) ? parsed.freeClaimEndAt : null,
    revision: row.revision,
    updatedAt: row.updated_at,
  } as CursorTheme;
}

function mapEntitlement(row: EntitlementRow): CursorEntitlement {
  return {
    userId: Number(row.user_id),
    themeId: row.theme_id,
    source: row.source,
    requiredTier: row.required_tier,
    paidMilliPoints: Number(row.paid_milli_points ?? 0),
    claimedMonth: row.claimed_month,
    createdAt: Number(row.created_at),
  };
}

export class D1CursorThemeMapper implements CursorThemeRepository {
  constructor(private readonly db: D1Binding) {}

  async list(includeHidden: boolean): Promise<CursorTheme[]> {
    const result = await this.db.prepare(
      `SELECT payload, revision, updated_at FROM cursor_themes ${includeHidden ? "" : "WHERE enabled = 1"} ORDER BY sort_order, id`,
    ).all<Row>();
    return (result.results ?? []).map(map);
  }

  async find(id: string): Promise<CursorTheme | null> {
    const row = await this.db.prepare("SELECT payload, revision, updated_at FROM cursor_themes WHERE id = ?").bind(id).first<Row>();
    return row ? map(row) : null;
  }

  async create(theme: CursorTheme, actor: number): Promise<boolean> {
    const result = await this.db.prepare(
      "INSERT OR IGNORE INTO cursor_themes (id, payload, enabled, sort_order, revision, updated_by, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)",
    ).bind(theme.id, JSON.stringify(theme), theme.enabled ? 1 : 0, theme.sortOrder, actor, theme.updatedAt).run();
    return Number(result.meta?.changes ?? 0) === 1;
  }

  async update(theme: CursorTheme, expectedRevision: number, actor: number): Promise<boolean> {
    const result = await this.db.prepare(
      "UPDATE cursor_themes SET payload = ?, enabled = ?, sort_order = ?, revision = revision + 1, updated_by = ?, updated_at = ? WHERE id = ? AND revision = ?",
    ).bind(JSON.stringify(theme), theme.enabled ? 1 : 0, theme.sortOrder, actor, theme.updatedAt, theme.id, expectedRevision).run();
    return Number(result.meta?.changes ?? 0) === 1;
  }

  async findPublisherName(userId: number): Promise<string | null> {
    const row = await this.db.prepare(
      "SELECT username, nickname, role FROM sys_user WHERE id = ? LIMIT 1",
    ).bind(userId).first<{ username: string; nickname: string | null; role: string | null }>();
    if (!row) return null;
    const nickname = row.nickname?.trim();
    if (nickname) return nickname.slice(0, 80);
    if (row.role?.toUpperCase() === "ADMIN" && row.username.toLowerCase() === "admin") return "Lyraora";
    return row.username.trim().slice(0, 80) || null;
  }

  async findEntitlement(userId: number, themeId: string): Promise<CursorEntitlement | null> {
    const row = await this.db.prepare(
      "SELECT user_id, theme_id, source, required_tier, paid_milli_points, claimed_month, created_at FROM cursor_theme_entitlements WHERE user_id = ? AND theme_id = ?",
    ).bind(userId, themeId).first<EntitlementRow>();
    return row ? mapEntitlement(row) : null;
  }

  async listEntitlements(userId: number): Promise<CursorEntitlement[]> {
    const result = await this.db.prepare(
      "SELECT user_id, theme_id, source, required_tier, paid_milli_points, claimed_month, created_at FROM cursor_theme_entitlements WHERE user_id = ?",
    ).bind(userId).all<EntitlementRow>();
    return (result.results ?? []).map(mapEntitlement);
  }

  async grantEntitlement(entitlement: CursorEntitlement): Promise<CursorEntitlement> {
    await this.db.prepare(
      `INSERT OR IGNORE INTO cursor_theme_entitlements
         (user_id, theme_id, source, required_tier, paid_milli_points, claimed_month, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      entitlement.userId,
      entitlement.themeId,
      entitlement.source,
      entitlement.requiredTier,
      entitlement.paidMilliPoints,
      entitlement.claimedMonth,
      entitlement.createdAt,
    ).run();
    return (await this.findEntitlement(entitlement.userId, entitlement.themeId)) ?? entitlement;
  }

  async purchaseTheme(
    userId: number,
    themeId: string,
    requiredTier: CursorTier,
    priceMilli: number,
    claimedMonth: string,
    createdAt: number,
    remark: string,
  ): Promise<CursorPurchaseOutcome> {
    const existing = await this.findEntitlement(userId, themeId);
    if (existing) {
      const bal = await this.db.prepare("SELECT balance FROM available_points WHERE user_id = ?").bind(userId).first<{ balance: number }>();
      return { status: "already_owned", entitlement: existing, balanceMilli: Number(bal?.balance ?? 0) };
    }
    const bizKey = `${userId}:${themeId}`;
    // Expire overdue lots, debit ledger atomically only if balance covers priceMilli and theme is unowned,
    // then persist permanent entitlement strictly tied to the ledger insert.
    await this.db.batch([
      ...pointsExpiryStatements(this.db, userId),
      this.db.prepare(
        `INSERT INTO points_ledger (
           user_id, biz_type, biz_key, biz_ref, amount, balance_after, balance_delta, remark
         )
         SELECT ?, 'cursor-purchase', ?, ?, ?, p.balance - ?, -?, ?
         FROM sys_user_points AS p
         JOIN available_points AS av ON av.user_id = p.user_id
         WHERE p.user_id = ?
           AND av.balance >= ?
           AND NOT EXISTS (SELECT 1 FROM cursor_theme_entitlements WHERE user_id = ? AND theme_id = ?)
         ON CONFLICT(biz_type, biz_key) DO NOTHING`,
      ).bind(userId, bizKey, themeId, priceMilli, priceMilli, priceMilli, remark, userId, priceMilli, userId, themeId),
      this.db.prepare(
        `INSERT OR IGNORE INTO cursor_theme_entitlements
           (user_id, theme_id, source, required_tier, paid_milli_points, claimed_month, created_at)
         SELECT ?, ?, 'purchase', ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM points_ledger WHERE biz_type = 'cursor-purchase' AND biz_key = ? AND user_id = ?)`,
      ).bind(userId, themeId, requiredTier, priceMilli, claimedMonth, createdAt, bizKey, userId),
    ]);
    const [after, bal] = await Promise.all([
      this.findEntitlement(userId, themeId),
      this.db.prepare("SELECT balance FROM available_points WHERE user_id = ?").bind(userId).first<{ balance: number }>(),
    ]);
    const balanceMilli = Number(bal?.balance ?? 0);
    if (!after) return { status: "insufficient_points", entitlement: null, balanceMilli };
    return { status: "purchased", entitlement: after, balanceMilli };
  }

  async monthlyTierClaimCounts(userId: number, month: string): Promise<MonthlyTierClaimSummary> {
    const result = await this.db.prepare(
      `SELECT required_tier, COUNT(*) AS count
       FROM cursor_theme_entitlements
       WHERE user_id = ? AND claimed_month = ? AND source = 'tier_claim'
       GROUP BY required_tier`,
    ).bind(userId, month).all<{ required_tier: CursorTier; count: number }>();
    const byTier: Record<CursorTier, number> = { FREE: 0, PLUS: 0, PRO: 0, ULTRA: 0 };
    let total = 0;
    for (const row of result.results ?? []) {
      const count = Number(row.count ?? 0);
      if (row.required_tier in byTier) byTier[row.required_tier] = count;
      total += count;
    }
    return { month, total, byTier };
  }
}
