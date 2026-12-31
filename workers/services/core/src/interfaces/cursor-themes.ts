export type CursorTier = "FREE" | "PLUS" | "PRO" | "ULTRA";
export type CursorEntitlementSource = "tier_claim" | "free_claim" | "purchase";

export interface CursorHotspot {
  x: number;
  y: number;
}

export interface CursorTheme {
  id: string;
  title: string;
  description: string;
  author: string;
  version: string;
  minRequiredVersion?: string;
  previewUrl: string;
  packageUrl: string;
  packageSha256: string;
  animated: boolean;
  enabled: boolean;
  sortOrder: number;
  requiredTier: CursorTier;
  pricePoints: number;
  freeClaimEnabled: boolean;
  freeClaimStartAt: number | null;
  freeClaimEndAt: number | null;
  hotspots?: Record<string, CursorHotspot>;
  revision: number;
  updatedAt: number;
}

export interface CursorEntitlement {
  userId: number;
  themeId: string;
  source: CursorEntitlementSource;
  requiredTier: CursorTier;
  paidMilliPoints: number;
  claimedMonth: string;
  createdAt: number;
}

export interface MonthlyTierClaimSummary {
  month: string;
  total: number;
  byTier: Record<CursorTier, number>;
}

export interface CursorThemeView extends CursorTheme {
  owned: boolean;
  ownedSource?: CursorEntitlementSource;
  requiresAuth: boolean;
  freeClaimActive: boolean;
  canClaimTier: boolean;
  canClaimFree: boolean;
  canPurchase: boolean;
  canDownload: boolean;
}

export interface CursorViewer {
  userId: number;
  effectiveTier: CursorTier;
}

export interface CursorPurchaseOutcome {
  status: "purchased" | "already_owned" | "insufficient_points";
  entitlement: CursorEntitlement | null;
  balanceMilli: number;
}

export interface CursorThemeRepository {
  list(includeHidden: boolean): Promise<CursorTheme[]>;
  find(id: string): Promise<CursorTheme | null>;
  create(theme: CursorTheme, actor: number): Promise<boolean>;
  update(theme: CursorTheme, expectedRevision: number, actor: number): Promise<boolean>;
  findPublisherName?(userId: number): Promise<string | null>;
  findEntitlement?(userId: number, themeId: string): Promise<CursorEntitlement | null>;
  listEntitlements?(userId: number): Promise<CursorEntitlement[]>;
  grantEntitlement?(entitlement: CursorEntitlement): Promise<CursorEntitlement>;
  purchaseTheme?(userId: number, themeId: string, requiredTier: CursorTier, priceMilli: number, claimedMonth: string, createdAt: number, remark: string): Promise<CursorPurchaseOutcome>;
  monthlyTierClaimCounts?(userId: number, month: string): Promise<MonthlyTierClaimSummary>;
}
