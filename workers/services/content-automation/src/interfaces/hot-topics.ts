/**
 * 今日爆款选题（Phase-1 MVP）的领域类型与端口。
 *
 * 数据来源说明（重要）：小红书 / 抖音 / 微博榜单默认来自第三方聚合 JSON
 * （HOT_TOPICS_AGGREGATOR_URL 可覆盖），B站 / 头条来自平台公开接口。
 * 聚合源的免责声明指出：榜单数据归各平台所有，不得用于商业用途。
 * 因此本功能默认关闭（HOT_TOPICS_ENABLED），且抓取层被隔离在
 * HotTopicsSourcePort 后面——正式商用前必须替换为已获授权的数据源，
 * 只需新增一个实现该端口的 adapter 并在 index.ts 换绑，服务层不改。
 */

export const HOT_TOPIC_PLATFORMS = [
  "xiaohongshu",
  "douyin",
  "weibo",
  "bilibili",
  "toutiao",
  "x",
  "youtube",
  "hackernews",
  "bluesky", "github", "zhihu", "zhihudaily", "theverge", "arstechnica", "wired",
] as const;
export type HotTopicPlatform = (typeof HOT_TOPIC_PLATFORMS)[number];

export const HOT_TOPIC_PLATFORM_NAMES: Record<HotTopicPlatform, string> = {
  xiaohongshu: "小红书",
  douyin: "抖音",
  weibo: "微博",
  bilibili: "B站",
  toutiao: "头条",
  x: "X",
  youtube: "YouTube",
  hackernews: "Hacker News",
  bluesky: "Bluesky",
  github: "GitHub Trending", zhihu: "知乎热榜", zhihudaily: "知乎日报",
  theverge: "The Verge", arstechnica: "Ars Technica", wired: "WIRED",
};

export type HotTopicVerdict = "recommend" | "format" | "caution";
export const HOT_TOPIC_VERDICT_LABELS: Record<HotTopicVerdict, string> = {
  recommend: "推荐发",
  format: "借格式",
  caution: "慎蹭",
};

export type HotTopicLifecycle = "new" | "rising" | "burst" | "steady" | "fading";
export const HOT_TOPIC_LIFECYCLE_LABELS: Record<HotTopicLifecycle, string> = {
  new: "新上榜",
  rising: "上升期",
  burst: "爆发期",
  steady: "平稳",
  fading: "衰退期",
};

export type HotTopicConfidence = "high" | "medium" | "low";

export interface HotTopicScore {
  /** 0-100 加权总分。仅为排序参考，绝不是爆款概率。 */
  total: number;
  breakdown: {
    heat: number;
    momentum: number;
    platformFit: number;
    differentiation: number;
    emotion: number;
    accountFit: number;
  };
  confidence: HotTopicConfidence;
  confidenceReason: string;
}

/** 对外契约中的 HotTopic（camelCase），与前端卡片 / Agent 工具共用。 */
export interface TopicEvidence {
  publishedAt: string;
  likes?: number;
  followers?: number;
  authorUrl?: string;
}
export const EDITORIAL_SOURCES = new Set<HotTopicPlatform>(["zhihudaily", "theverge", "arstechnica", "wired"]);

export interface HotTopic {
  evidence?: TopicEvidence;
  /** 稳定去重键：platform + ':' + normalizedTitle。 */
  id: string;
  platform: HotTopicPlatform;
  platformName: string;
  rank: number;
  title: string;
  url: string;
  hot: number | null;
  hotLabel: string;
  tag: string | null;
  verdict: HotTopicVerdict;
  verdictLabel: string;
  angle: string;
  category: string | null;
  lifecycle: HotTopicLifecycle;
  lifecycleLabel: string;
  /** previousRank - rank，正数 = 上升；新上榜 / 无历史时为 null。 */
  rankDelta: number | null;
  previousRank: number | null;
  score: HotTopicScore;
  fetchedAt: string;
  /** 仅在已保存列表 / 保存结果中出现：saved 行 id，删除时用它。 */
  savedId?: number;
}

/** 抓取层归一化后的单条榜单项（尚未做判定与打分）。 */
export interface RawHotTopicItem {
  evidence?: TopicEvidence;
  rank: number;
  title: string;
  url: string;
  hot: number | null;
  hotLabel: string;
  tag: string | null;
  category: string | null;
}

/** 抓取层归一化后的单平台榜单。 */
export interface RawHotTopicBoard {
  platform: HotTopicPlatform;
  boardName: string;
  fetchedAt: string;
  items: RawHotTopicItem[];
}

/** 单平台抓取结果：失败只影响该平台，保留旧快照，绝不拖垮整轮刷新。 */
export type HotTopicSourceResult =
  | { platform: HotTopicPlatform; ok: true; board: RawHotTopicBoard }
  | { platform: HotTopicPlatform; ok: false; error: string };

/**
 * 热榜数据源端口。实现必须：每个平台独立成败、所有出站请求带超时、
 * 错误只回传归一化原因（不回传上游响应体 / 凭据）。
 */
export interface HotTopicsSourcePort {
  fetchBoards(): Promise<HotTopicSourceResult[]>;
}

export interface StoredHotTopicItem extends RawHotTopicItem {
  normalizedTitle: string;
}

export interface StoredHotTopicSnapshot {
  id: number;
  platform: HotTopicPlatform;
  boardName: string;
  fetchedAt: string;
  items: StoredHotTopicItem[];
}

export interface SavedHotTopicRow {
  id: number;
  ownerId: number;
  platform: HotTopicPlatform;
  normalizedTitle: string;
  topic: HotTopic;
  createdAt: string;
}

/**
 * 生命周期 / 排名变化的对比基准年龄：榜单每 10 分钟刷新一轮，
 * 若只跟上一轮（10 分钟前）比，排名抖动会被误判成上升 / 爆发 / 衰退，
 * 因此基准取约 1 小时前的快照。
 */
export const HOT_TOPIC_BASELINE_TARGET_AGE_MS = 60 * 60 * 1000;
/** 基准快照至少要比最新快照旧这么久才合格；不够旧时退回上一轮快照。 */
export const HOT_TOPIC_BASELINE_MIN_AGE_MS = 45 * 60 * 1000;

/** Content Automation 自有 D1 的持久化端口（快照 + 用户保存的选题）。 */
export interface HotTopicsRepository {
  /** 保存一轮某平台快照；同平台同 fetchedAt 重复写入视为同一轮，返回快照 id。 */
  saveSnapshot(board: RawHotTopicBoard, items: StoredHotTopicItem[]): Promise<number>;
  /**
   * 每平台返回 [最新快照, 对比基准快照?]，用于排名变化 / 生命周期 / 势头评分。
   * 基准选择：在 fetched_at <= 最新 - HOT_TOPIC_BASELINE_MIN_AGE_MS 的快照中，
   * 取 fetched_at 最接近「最新 - HOT_TOPIC_BASELINE_TARGET_AGE_MS」的一份
   * （等距时取较新的一份）；没有足够旧的快照时退回上一轮快照；
   * 只有一轮快照时只返回最新一份（无对比）。
   */
  latestAndBaselineSnapshots(): Promise<Map<HotTopicPlatform, StoredHotTopicSnapshot[]>>;
  /** 全部平台中最新快照的 fetched_at；无快照返回 null。供查询前新鲜度检查。 */
  latestSnapshotFetchedAt(): Promise<string | null>;
  /** 立即隐藏早于 cutoffIso 的快照，分批清理并返回本轮实际删除的快照数。 */
  pruneSnapshots(cutoffIso: string): Promise<number>;
  /**
   * 原子抢占刷新名额：距上次尝试不足 minIntervalMs 时返回 false。
   * force=true 时无条件抢占（内部手动刷新）。
   */
  claimRefresh(nowIso: string, minIntervalMs: number, force: boolean): Promise<boolean>;
  markRefreshSuccess(nowIso: string): Promise<void>;
  lastRefreshAttemptAt(): Promise<string | null>;
  /** 保存选题；已存在（同属主+平台+归一化标题）时返回已有行且 alreadySaved=true。 */
  saveTopic(ownerId: number, topic: HotTopic, normalizedTitle: string, nowIso: string):
    Promise<{ row: SavedHotTopicRow; alreadySaved: boolean }>;
  listSaved(ownerId: number, limit: number): Promise<SavedHotTopicRow[]>;
  /** 按 saved 行 id 删除，严格属主隔离；不存在 / 非属主返回 false。 */
  deleteSaved(ownerId: number, savedId: number): Promise<boolean>;
  /** 按话题去重键（platform + 归一化标题）删除，同样严格属主隔离。 */
  deleteSavedByKey(ownerId: number, platform: HotTopicPlatform, normalizedTitle: string): Promise<boolean>;
}

export interface HotTopicsQuery {
  platform?: HotTopicPlatform;
  verdict?: HotTopicVerdict;
  /** Explicit subject constraint, independent of account preferences. */
  topic?: string;
  niche?: string;
  limit?: number;
}

export interface HotTopicsBoardView {
  platform: HotTopicPlatform;
  platformName: string;
  boardName: string;
  fetchedAt: string;
  items: HotTopic[];
}

export interface HotTopicsRefreshSummary {
  refreshed: Array<{ platform: HotTopicPlatform; ok: boolean; count: number; error?: string }>;
  generatedAt: string;
}
