import type {
  CursorEntitlement,
  CursorHotspot,
  CursorTheme,
  CursorThemeRepository,
  CursorThemeView,
  CursorTier,
  CursorViewer,
  MonthlyTierClaimSummary,
} from "../interfaces/cursor-themes.js";

const CURSOR_ROLES = new Set([
  "Arrow", "Help", "AppStarting", "Wait", "Crosshair", "IBeam", "NWPen", "No",
  "SizeNS", "SizeWE", "SizeNWSE", "SizeNESW", "SizeAll", "UpArrow", "Hand", "Pin", "Person",
]);
const TIER_RANK: Record<CursorTier, number> = { FREE: 0, PLUS: 1, PRO: 2, ULTRA: 3 };
const SEMVER_RE = /^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([a-zA-Z0-9.-]+))?$/;
const MAX_PRICE_POINTS = 1_000_000;

export function normalizeCursorTier(value: unknown): CursorTier {
  if (typeof value !== "string") return "FREE";
  const upper = value.trim().toUpperCase();
  return upper === "PLUS" || upper === "PRO" || upper === "ULTRA" ? upper : "FREE";
}

export function compareSemver(a: string, b: string): number {
  const ma = SEMVER_RE.exec(a.trim());
  const mb = SEMVER_RE.exec(b.trim());
  if (!ma || !mb) return a.localeCompare(b);
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff;
  }
  const pa = ma[4];
  const pb = mb[4];
  if (!pa && !pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  return pa.localeCompare(pb);
}

/** China standard time (UTC+8) calendar month key for monthly tier-claim counts. */
export function currentClaimMonth(nowMs: number): string {
  const date = new Date(nowMs + 8 * 3600 * 1000);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function emptyMonthlySummary(month: string): MonthlyTierClaimSummary {
  return { month, total: 0, byTier: { FREE: 0, PLUS: 0, PRO: 0, ULTRA: 0 } };
}

function normalizeHotspots(raw: unknown): Record<string, CursorHotspot> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new CursorThemeError(400, "热点配置格式不正确");
  const result: Record<string, CursorHotspot> = {};
  for (const [role, point] of Object.entries(raw as Record<string, unknown>)) {
    if (!CURSOR_ROLES.has(role)) throw new CursorThemeError(400, `未知的光标角色：${role}`);
    if (point === null || point === undefined) continue;
    if (typeof point !== "object" || Array.isArray(point)) throw new CursorThemeError(400, `热点坐标格式不正确：${role}`);
    const { x, y } = point as { x?: unknown; y?: unknown };
    if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
      throw new CursorThemeError(400, `热点坐标必须在 0 到 1 之间：${role}`);
    }
    result[role] = { x: Math.round(x * 1e6) / 1e6, y: Math.round(y * 1e6) / 1e6 };
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export class CursorThemeError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function text(value: unknown, name: string, max: number, required = true): string {
  if (typeof value !== "string" || value.trim().length > max || (required && !value.trim())) {
    throw new CursorThemeError(400, `${name}格式不正确，最大长度 ${max}`);
  }
  return value.trim();
}

function url(value: unknown, required: boolean): string {
  const raw = text(value, "资源地址", 2048, required);
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password && !parsed.hash) return parsed.toString();
  } catch { /* Reject invalid resource locations before publishing the catalog. */ }
  throw new CursorThemeError(400, "资源地址必须为无账号密码的 HTTPS 地址");
}

function parseOptionalTimestamp(value: unknown, label: string): number | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) throw new CursorThemeError(400, `${label}格式不正确`);
    return value;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value.trim());
    if (!Number.isFinite(parsed) || parsed < 0) throw new CursorThemeError(400, `${label}格式不正确`);
    return parsed;
  }
  throw new CursorThemeError(400, `${label}格式不正确`);
}

function isFreeClaimActive(theme: CursorTheme, now: number): boolean {
  if (!theme.freeClaimEnabled) return false;
  if (theme.freeClaimStartAt !== null && now < theme.freeClaimStartAt) return false;
  if (theme.freeClaimEndAt !== null && now > theme.freeClaimEndAt) return false;
  return true;
}

function isPubliclyFree(theme: CursorTheme): boolean {
  return theme.requiredTier === "FREE" && theme.pricePoints <= 0 && !theme.freeClaimEnabled;
}

function toView(theme: CursorTheme, viewer: CursorViewer | null, entitlement: CursorEntitlement | null, now: number): CursorThemeView {
  const owned = Boolean(entitlement);
  const requiresAuth = !isPubliclyFree(theme);
  const freeClaimActive = isFreeClaimActive(theme, now);
  const viewerRank = viewer ? TIER_RANK[viewer.effectiveTier] : -1;
  const canClaimTier = !owned && theme.requiredTier !== "FREE" && viewer !== null && viewerRank >= TIER_RANK[theme.requiredTier];
  const canClaimFree = !owned && freeClaimActive;
  const canPurchase = !owned && theme.pricePoints > 0;
  const canDownload = !requiresAuth || owned;
  return {
    ...theme,
    packageUrl: canDownload ? theme.packageUrl : "",
    owned,
    ...(entitlement ? { ownedSource: entitlement.source } : {}),
    requiresAuth,
    freeClaimActive,
    canClaimTier,
    canClaimFree,
    canPurchase,
    canDownload,
  };
}

export class CursorThemeService {
  constructor(private readonly repository: CursorThemeRepository, private readonly now = () => Date.now()) {}

  async list(admin = false, viewer: CursorViewer | null = null) {
    const records = await this.repository.list(admin);
    if (admin) return { records };
    const now = this.now();
    const entitlements = viewer && this.repository.listEntitlements
      ? await this.repository.listEntitlements(viewer.userId)
      : [];
    const byTheme = new Map(entitlements.map((entry) => [entry.themeId, entry]));
    const monthlyTierClaimCounts = viewer && this.repository.monthlyTierClaimCounts
      ? await this.repository.monthlyTierClaimCounts(viewer.userId, currentClaimMonth(now))
      : viewer ? emptyMonthlySummary(currentClaimMonth(now)) : null;
    return {
      records: records.map((theme) => toView(theme, viewer, byTheme.get(theme.id) ?? null, now)),
      monthlyTierClaimCounts,
    };
  }

  async detail(id: string, viewer: CursorViewer | null = null) {
    const record = await this.repository.find(id);
    if (!record?.enabled) throw new CursorThemeError(404, "光标主题不存在或已下架");
    const entitlement = viewer && this.repository.findEntitlement
      ? await this.repository.findEntitlement(viewer.userId, id)
      : null;
    return toView(record, viewer, entitlement, this.now());
  }

  async authorizeDownload(id: string, viewer: CursorViewer | null, isAdmin = false): Promise<CursorTheme> {
    const record = await this.repository.find(id);
    if (!record || (!isAdmin && !record.enabled)) throw new CursorThemeError(404, "光标主题不存在或已下架");
    if (isAdmin || isPubliclyFree(record)) return record;
    if (!viewer) throw new CursorThemeError(401, "请先登录后再领取或下载此主题");
    const entitlement = this.repository.findEntitlement
      ? await this.repository.findEntitlement(viewer.userId, id)
      : null;
    if (!entitlement) throw new CursorThemeError(403, "请先领取或购买后再下载此主题");
    return record;
  }

  async claim(id: string, viewer: CursorViewer | null) {
    if (!viewer) throw new CursorThemeError(401, "请先登录后再领取此主题");
    const record = await this.repository.find(id);
    if (!record?.enabled) throw new CursorThemeError(404, "光标主题不存在或已下架");
    if (!this.repository.grantEntitlement || !this.repository.findEntitlement) {
      throw new CursorThemeError(503, "领取服务暂不可用");
    }
    const existing = await this.repository.findEntitlement(viewer.userId, id);
    const now = this.now();
    const month = currentClaimMonth(now);
    if (existing) {
      const monthlyTierClaimCounts = this.repository.monthlyTierClaimCounts
        ? await this.repository.monthlyTierClaimCounts(viewer.userId, month)
        : emptyMonthlySummary(month);
      return { theme: toView(record, viewer, existing, now), monthlyTierClaimCounts };
    }

    const freeActive = isFreeClaimActive(record, now);
    const tierEligible = record.requiredTier !== "FREE" && TIER_RANK[viewer.effectiveTier] >= TIER_RANK[record.requiredTier];
    let source: CursorEntitlement["source"];
    if (freeActive) source = "free_claim";
    else if (tierEligible) source = "tier_claim";
    else if (record.freeClaimEnabled) throw new CursorThemeError(403, "当前不在限时免费领取时间内");
    else if (record.requiredTier !== "FREE") throw new CursorThemeError(403, `需要 ${record.requiredTier} 或更高会员档位才能免费领取`);
    else throw new CursorThemeError(400, "此主题无需领取，可直接使用");

    const granted = await this.repository.grantEntitlement({
      userId: viewer.userId,
      themeId: record.id,
      source,
      requiredTier: source === "tier_claim" ? record.requiredTier : "FREE",
      paidMilliPoints: 0,
      claimedMonth: month,
      createdAt: now,
    });
    const monthlyTierClaimCounts = this.repository.monthlyTierClaimCounts
      ? await this.repository.monthlyTierClaimCounts(viewer.userId, month)
      : emptyMonthlySummary(month);
    return { theme: toView(record, viewer, granted, now), monthlyTierClaimCounts };
  }

  async purchase(id: string, viewer: CursorViewer | null) {
    if (!viewer) throw new CursorThemeError(401, "请先登录后再购买此主题");
    const record = await this.repository.find(id);
    if (!record?.enabled) throw new CursorThemeError(404, "光标主题不存在或已下架");
    if (record.pricePoints <= 0) throw new CursorThemeError(400, "此主题未开启积分购买");
    if (!this.repository.purchaseTheme) throw new CursorThemeError(503, "购买服务暂不可用");
    const priceMilli = Math.round(record.pricePoints * 1000);
    if (!Number.isSafeInteger(priceMilli) || priceMilli <= 0) throw new CursorThemeError(400, "积分价格配置无效");
    const now = this.now();
    const month = currentClaimMonth(now);
    const outcome = await this.repository.purchaseTheme(
      viewer.userId, record.id, record.requiredTier, priceMilli, month, now, `购买光标主题：${record.title}`,
    );
    if (outcome.status === "insufficient_points" || !outcome.entitlement) {
      throw new CursorThemeError(400, "积分不足，请先获取积分");
    }
    const monthlyTierClaimCounts = this.repository.monthlyTierClaimCounts
      ? await this.repository.monthlyTierClaimCounts(viewer.userId, month)
      : emptyMonthlySummary(month);
    return {
      theme: toView(record, viewer, outcome.entitlement, now),
      balanceMilli: outcome.balanceMilli,
      monthlyTierClaimCounts,
    };
  }

  async save(payload: Record<string, unknown>, actor: number, id?: string): Promise<CursorTheme> {
    const existing = id ? await this.repository.find(id) : null;
    if (id && !existing) throw new CursorThemeError(404, "光标主题不存在");
    const merged = { ...existing, ...payload };
    const themeId = id ?? text(payload.id, "主题 ID", 64);
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(themeId)) throw new CursorThemeError(400, "主题 ID 只能使用小写英文、数字、下划线和短横线");
    if (typeof merged.enabled !== "boolean" || typeof merged.animated !== "boolean") throw new CursorThemeError(400, "主题状态格式不正确");
    if (typeof merged.sortOrder !== "number" || !Number.isInteger(merged.sortOrder) || Math.abs(merged.sortOrder) > 99999) throw new CursorThemeError(400, "排序值格式不正确");
    const sha = text(merged.packageSha256, "SHA-256", 64).toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(sha)) throw new CursorThemeError(400, "资源包 SHA-256 必须为 64 位十六进制");
    const version = text(merged.version, "版本", 32);
    if (!SEMVER_RE.test(version)) throw new CursorThemeError(400, "版本格式应为 1.0.0");

    let minRequiredVersion: string | undefined;
    const rawMinVer = Object.prototype.hasOwnProperty.call(payload, "minRequiredVersion")
      ? payload.minRequiredVersion
      : existing?.minRequiredVersion;
    if (rawMinVer !== undefined && rawMinVer !== null && rawMinVer !== "") {
      minRequiredVersion = text(rawMinVer, "最低可用版本", 32);
      if (!SEMVER_RE.test(minRequiredVersion)) throw new CursorThemeError(400, "最低可用版本格式应为 1.0.0");
      if (compareSemver(minRequiredVersion, version) > 0) throw new CursorThemeError(400, "最低可用版本不能高于当前版本");
    }

    const rawTier = Object.prototype.hasOwnProperty.call(payload, "requiredTier")
      ? payload.requiredTier
      : existing?.requiredTier ?? "FREE";
    if (typeof rawTier !== "string" || !["FREE", "PLUS", "PRO", "ULTRA"].includes(rawTier.trim().toUpperCase())) {
      throw new CursorThemeError(400, "最低会员档位格式不正确");
    }
    const requiredTier = normalizeCursorTier(rawTier);

    const rawPrice = Object.prototype.hasOwnProperty.call(payload, "pricePoints")
      ? payload.pricePoints
      : existing?.pricePoints ?? 0;
    const pricePoints = typeof rawPrice === "number" ? rawPrice : rawPrice === "" || rawPrice === null || rawPrice === undefined ? 0 : NaN;
    if (!Number.isFinite(pricePoints) || pricePoints < 0 || pricePoints > MAX_PRICE_POINTS || Math.round(pricePoints * 100) !== pricePoints * 100) {
      throw new CursorThemeError(400, "积分价格必须为 0 至 1000000 之间的数字（最多两位小数）");
    }

    const freeClaimEnabled = Object.prototype.hasOwnProperty.call(payload, "freeClaimEnabled")
      ? payload.freeClaimEnabled
      : existing?.freeClaimEnabled ?? false;
    if (typeof freeClaimEnabled !== "boolean") throw new CursorThemeError(400, "限免开关格式不正确");
    const freeClaimStartAt = parseOptionalTimestamp(
      Object.prototype.hasOwnProperty.call(payload, "freeClaimStartAt") ? payload.freeClaimStartAt : existing?.freeClaimStartAt,
      "限免开始时间",
    );
    const freeClaimEndAt = parseOptionalTimestamp(
      Object.prototype.hasOwnProperty.call(payload, "freeClaimEndAt") ? payload.freeClaimEndAt : existing?.freeClaimEndAt,
      "限免结束时间",
    );
    if (freeClaimStartAt !== null && freeClaimEndAt !== null && freeClaimEndAt <= freeClaimStartAt) {
      throw new CursorThemeError(400, "限免结束时间必须晚于开始时间");
    }

    if (existing && payload.revision !== existing.revision) throw new CursorThemeError(409, "主题已被其他管理员修改，请刷新后重试");

    // Author is always bound to the publishing administrator account, never spoofed from the client body.
    const publisherName = this.repository.findPublisherName ? await this.repository.findPublisherName(actor) : null;
    const author = existing?.author?.trim() || publisherName || "Lyraora";

    const hotspots = Object.prototype.hasOwnProperty.call(payload, "hotspots")
      ? normalizeHotspots(payload.hotspots)
      : normalizeHotspots(existing?.hotspots);
    const theme: CursorTheme = {
      id: themeId,
      title: text(merged.title, "名称", 80),
      description: text(merged.description ?? "", "描述", 2000, false),
      author,
      version,
      ...(minRequiredVersion ? { minRequiredVersion } : {}),
      previewUrl: url(merged.previewUrl ?? "", false),
      packageUrl: url(merged.packageUrl, true),
      packageSha256: sha,
      animated: merged.animated,
      enabled: merged.enabled,
      sortOrder: merged.sortOrder,
      requiredTier,
      pricePoints,
      freeClaimEnabled,
      freeClaimStartAt,
      freeClaimEndAt,
      ...(hotspots ? { hotspots } : {}),
      revision: (existing?.revision ?? 0) + 1,
      updatedAt: this.now(),
    };
    const saved = existing
      ? await this.repository.update(theme, existing.revision, actor)
      : await this.repository.create(theme, actor);
    if (!saved) throw new CursorThemeError(409, "主题已存在或已被修改，请刷新后重试");
    return theme;
  }
}
