import { clusterEvents } from "./topic-clusters.js";
import type { TopicResearchPort } from "../interfaces/topic-research.js";
import { researchTopics } from "./topic-research-service.js";
import {
  EDITORIAL_SOURCES,
  HOT_TOPIC_LIFECYCLE_LABELS,
  HOT_TOPIC_PLATFORM_NAMES,
  HOT_TOPIC_PLATFORMS,
  HOT_TOPIC_VERDICT_LABELS,
  type HotTopic,
  type HotTopicConfidence,
  type HotTopicLifecycle,
  type HotTopicPlatform,
  type HotTopicScore,
  type HotTopicVerdict,
  type HotTopicsBoardView,
  type HotTopicsQuery,
  type HotTopicsRefreshSummary,
  type HotTopicsRepository,
  type HotTopicsSourcePort,
  type RawHotTopicItem,
  type StoredHotTopicItem,
  type StoredHotTopicSnapshot,
} from "../interfaces/hot-topics.js";

export class HotTopicsError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** 评分权重（契约固定）：总分只是排序参考，绝不是爆款概率。 */
export const HOT_TOPIC_SCORE_WEIGHTS = {
  heat: 0.2,
  momentum: 0.15,
  platformFit: 0.15,
  differentiation: 0.15,
  emotion: 0.1,
  accountFit: 0.25,
} as const;

/** 快照保留窗口：超过 48 小时的快照在刷新时清理（10 分钟一轮，每平台约 288 份）。 */
export const HOT_TOPIC_SNAPSHOT_RETENTION_MS = 48 * 60 * 60 * 1000;
/**
 * 刷新名额的最小间隔：每 10 分钟至多真正抓取一次。
 * 聚合源本身约 10 分钟更新一轮，再勤也只是重复抓同一份数据；
 * claim 原子抢占保证多实例 / 并发查询不会重复抓取。
 */
export const HOT_TOPIC_REFRESH_MIN_INTERVAL_MS = 10 * 60 * 1000;
/**
 * 查询时若最新快照超过该年龄，顺带尝试一次受名额保护的刷新；
 * 未超过则直接查库、不发任何抓取请求。略大于刷新间隔，
 * 给定时任务留出先行刷新的机会，避免每次查询都抢名额。
 */
export const HOT_TOPIC_STALE_AFTER_MS = 12 * 60 * 1000;
const MAX_ITEMS_PER_BOARD = 50;
const MAX_SAVED_LIST = 200;

const clampScore = (value: number): number =>
  Math.max(0, Math.min(100, Math.round(value)));

/**
 * 标题归一化：NFKC + 小写 + 去掉空白/标点/符号。
 * 同一话题在不同快照、保存去重时都靠它对齐，所以规则必须稳定、纯函数。
 */
export function normalizeHotTopicTitle(title: string): string {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .slice(0, 200);
}

export function hotTopicId(platform: HotTopicPlatform, title: string): string {
  return `${platform}:${normalizeHotTopicTitle(title)}`;
}

/** 热度数字转中文标签，如 9475000 -> 947.5万；无热度返回空串。 */
export function formatHotLabel(hot: number | null): string {
  if (hot === null || !Number.isFinite(hot) || hot < 0) return "";
  if (hot >= 100_000_000) return `${trimDecimal(hot / 100_000_000)}亿`;
  if (hot >= 10_000) return `${trimDecimal(hot / 10_000)}万`;
  return String(Math.round(hot));
}

function trimDecimal(value: number): string {
  return (Math.round(value * 10) / 10).toString().replace(/\.0$/, "");
}

// ---------------------------------------------------------------------------
// 确定性判定（无模型调用）：慎蹭 > 借格式 > 推荐发。
// 关键词表刻意保守：宁可把敏感话题标成慎蹭，也不鼓励借势营销。
// ---------------------------------------------------------------------------

const CAUTION_RULES: Array<{ reason: string; keywords: string[] }> = [
  {
    reason: "政治/公共事务",
    keywords: [
      "政府", "政策", "外交", "军事", "战争", "选举", "主席", "总理", "外交部",
      "制裁", "领土", "台海", "两会", "反腐", "纪委", "官员", "部队", "导弹",
      "g20", "习近平", "特朗普", "边境", "国会", "总统", "首相", "内阁", "政变", "抗议", "示威",
    ],
  },
  {
    reason: "灾难/事故",
    keywords: [
      "地震", "洪水", "火灾", "爆炸", "车祸", "遇难", "伤亡", "坠毁", "坍塌",
      "疫情", "病毒感染", "泥石流", "台风登陆", "失联", "被困", "救援现场",
      "死亡", "身亡", "自杀", "凶杀", "枪击", "绑架",
    ],
  },
  {
    reason: "纪念/哀悼",
    keywords: ["逝世", "去世", "悼念", "默哀", "烈士", "纪念日", "周年祭", "遗体", "葬礼", "追悼"],
  },
  {
    reason: "明星个人事件",
    keywords: [
      "塌房", "绯闻", "恋情曝光", "出轨", "私生", "饭圈", "应援", "粉丝互撕",
      "离婚声明", "官宣离婚", "被曝离婚", "人设崩塌",
    ],
  },
];

const FORMAT_PATTERNS: Array<{ label: string; keywords: string[] }> = [
  { label: "挑战/跟拍", keywords: ["挑战", "跟拍", "合拍", "翻跳", "模仿秀", "同款"] },
  { label: "句式梗", keywords: ["谁懂啊", "救命", "听劝", "沉浸式", "家人们", "绝绝子", "yyds", "破防了"] },
  { label: "清单/盘点", keywords: ["清单", "盘点", "合集", "排行榜", "必备", "避坑", "攻略"] },
  { label: "教程/测评", keywords: ["教程", "测评", "开箱", "实测", "手把手", "保姆级"] },
  { label: "日常记录", keywords: ["vlog", "plog", "ootd", "一天吃什么", "打卡", "日常"] },
  { label: "变装/仿妆", keywords: ["变装", "仿妆", "穿搭公式", "妆容", "发型"] },
];

export interface HotTopicJudgement {
  verdict: HotTopicVerdict;
  angle: string;
}

/** 对单条话题做确定性判定并给出一句话发法。纯函数，可单测。 */
export function judgeHotTopic(title: string, category: string | null): HotTopicJudgement {
  const text = `${title} ${category ?? ""}`.toLowerCase();
  for (const rule of CAUTION_RULES) {
    if (rule.keywords.some((keyword) => text.includes(keyword))) {
      return {
        verdict: "caution",
        angle: `慎蹭：涉及${rule.reason}，不建议借势营销；如确与账号定位相关，只做中立信息整理并核实来源。`,
      };
    }
  }
  for (const pattern of FORMAT_PATTERNS) {
    if (pattern.keywords.some((keyword) => text.includes(keyword))) {
      return {
        verdict: "format",
        angle: `借格式：套用「${pattern.label}」的结构/句式，换成你账号方向的具体场景，别复述原事件本身。`,
      };
    }
  }
  return {
    verdict: "recommend",
    angle: recommendAngle(text),
  };
}

function recommendAngle(text: string): string {
  if (/ai|人工智能|大模型|工具|效率|软件|app/.test(text)) {
    return "结合你的方向做一次真实实测：给出具体场景、前后对比和可复制的步骤，标题带结果。";
  }
  if (/美食|吃|餐厅|菜谱|做饭|探店/.test(text)) {
    return "用探店/复刻切入：拍清价格、分量和踩坑点，给出适合谁去的明确结论。";
  }
  if (/旅行|旅游|景点|城市|酒店|民宿/.test(text)) {
    return "用路线清单切入：标注时间、预算和避坑点，让观众能直接照着走。";
  }
  if (/职场|工作|面试|简历|副业|赚钱|创业/.test(text)) {
    return "用亲身经历切入：讲清一个具体决策和代价，给出可执行的下一步清单。";
  }
  if (/健身|减肥|运动|健康|养生/.test(text)) {
    return "用打卡记录切入：公开周期、数据变化和注意事项，不夸大效果。";
  }
  if (/学习|考试|考研|英语|读书/.test(text)) {
    return "用方法拆解切入：给出可跟练的步骤和自查清单，附真实进度。";
  }
  return "结合你的账号方向切一个具体场景：用亲身经验或实测清单回应这个话题，标题带数字和明确结果。";
}

// ---------------------------------------------------------------------------
// 生命周期：用对比基准快照（约 1 小时前，见 interfaces 的基准选择语义）的排名 / 热度变化推导。
// ---------------------------------------------------------------------------

export function computeLifecycle(input: {
  rank: number;
  previousRank: number | null;
  hasPreviousSnapshot: boolean;
  hot: number | null;
  previousHot: number | null;
}): HotTopicLifecycle {
  if (!input.hasPreviousSnapshot) return "steady";
  if (input.previousRank === null) return "new";
  const delta = input.previousRank - input.rank;
  const hotRatio =
    input.hot !== null && input.previousHot !== null && input.previousHot > 0
      ? input.hot / input.previousHot
      : null;
  if (delta >= 8 || (input.rank <= 3 && delta >= 5) || (hotRatio !== null && hotRatio >= 2 && delta > 0)) {
    return "burst";
  }
  if (delta >= 2) return "rising";
  if (delta <= -3) return "fading";
  return "steady";
}

// ---------------------------------------------------------------------------
// 评分：六维 0-100，按契约权重合成。accountFit 占 25%，无 niche 时中性 50。
// ---------------------------------------------------------------------------

const PLATFORM_FIT_BASE: Record<HotTopicPlatform, number> = {
  xiaohongshu: 85,
  douyin: 85,
  bilibili: 75,
  weibo: 65,
  toutiao: 60,
  x: 70,
  youtube: 70,
  hackernews: 70,
  bluesky: 0, github: 70, zhihu: 70, zhihudaily: 0, wired: 0, theverge: 0, arstechnica: 0,
};

const EMOTION_KEYWORDS = [
  "笑", "哭", "怒", "惊", "感动", "治愈", "破防", "离谱", "绝了", "救命",
  "崩溃", "开心", "幸福", "焦虑", "心疼", "震撼", "浪漫", "可爱", "心动",
];

/** 把 niche / 标题切成可比对的词元：英文词 + 中文片段及其二元组。 */
export function tokenizeForFit(text: string): Set<string> {
  const tokens = new Set<string>();
  const chunks = text.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u);
  for (const chunk of chunks) {
    if (!chunk) continue;
    if (/^[a-z0-9]+$/.test(chunk)) {
      if (chunk.length >= 2) tokens.add(chunk);
      continue;
    }
    if (chunk.length >= 2 && chunk.length <= 8) tokens.add(chunk);
    for (let i = 0; i + 2 <= chunk.length; i += 1) {
      tokens.add(chunk.slice(i, i + 2));
    }
  }
  return tokens;
}

// Expand broad AI requests only: a named product or an extra qualifier must still match.
const AI_CONCEPT = /人工智能|大语言模型|大模型|智能体|(?<![a-z0-9])(?:ai|aigc|llms?|artificial intelligence|coding agents?|machine learning|chatgpt|openai|deepseek|claude|gemini|gpt|qwen)(?![a-z])/u;

function matchesSubject(topic: Pick<HotTopic, "title" | "category">, terms: string[]): boolean {
  const text = `${topic.title} ${topic.category ?? ""}`.normalize("NFKC").toLowerCase();
  return terms.every((term) => term === "ai" ? AI_CONCEPT.test(text) : text.includes(term));
}

// All current boards use China Standard Time (UTC+8).
function boardDay(ms: number): number {
  return Math.floor((ms + 8 * 3_600_000) / 86_400_000);
}

/** niche 与标题/分类的关键词重叠度 -> 0-100；无 niche 返回中性 50。 */
export function accountFitScore(niche: string | undefined, haystack: string): number {
  const trimmed = niche?.trim();
  if (!trimmed) return 50;
  const nicheTokens = tokenizeForFit(trimmed);
  if (nicheTokens.size === 0) return 50;
  const haystackTokens = tokenizeForFit(haystack);
  let matched = 0;
  for (const token of nicheTokens) {
    if (haystackTokens.has(token)) matched += 1;
  }
  const ratio = Math.min(1, matched / Math.min(nicheTokens.size, 6));
  return clampScore(25 + 75 * ratio);
}

export interface ScoreInput {
  platform: HotTopicPlatform;
  rank: number;
  boardSize: number;
  title: string;
  category: string | null;
  angle: string;
  verdict: HotTopicVerdict;
  lifecycle: HotTopicLifecycle;
  rankDelta: number | null;
  hot: number | null;
  niche?: string;
  hasPreviousSnapshot: boolean;
  fetchedAt: string;
  now: Date;
}

export function scoreHotTopic(input: ScoreInput): HotTopicScore {
  const boardSize = Math.max(1, input.boardSize);
  const heat = clampScore(
    boardSize === 1 ? 90 : 100 - ((input.rank - 1) * 70) / (boardSize - 1),
  );
  const momentum = clampScore(
    input.lifecycle === "burst"
      ? 95
      : input.lifecycle === "new"
        ? 70
        : input.lifecycle === "rising"
          ? 75 + Math.min(20, Math.max(0, input.rankDelta ?? 0) * 3)
          : input.lifecycle === "fading"
            ? 25
            : 50,
  );
  const platformFit = PLATFORM_FIT_BASE[input.platform];
  const text = `${input.title} ${input.category ?? ""}`;
  let differentiation = 55;
  if (/\d/.test(input.title)) differentiation += 12;
  if (/[？?]/.test(input.title)) differentiation += 8;
  if (/我|亲身|实测|踩坑|经验|复盘/.test(text)) differentiation += 10;
  if (/发布|宣布|回应|通报|声明/.test(text)) differentiation -= 12;
  if (input.verdict === "caution") differentiation -= 20;
  if (input.verdict === "format") differentiation += 8;
  differentiation = clampScore(Math.max(5, Math.min(95, differentiation)));

  const emotionHits = EMOTION_KEYWORDS.filter((keyword) => text.includes(keyword)).length;
  const emotion = clampScore(
    40 + Math.min(45, emotionHits * 15) + (/[！!？?]/.test(input.title) ? 5 : 0),
  );

  const hasNiche = Boolean(input.niche?.trim());
  const accountFit = accountFitScore(
    input.niche,
    `${input.title} ${input.category ?? ""}`,
  );

  const breakdown = { heat, momentum, platformFit, differentiation, emotion, accountFit };
  const total = clampScore(
    breakdown.heat * HOT_TOPIC_SCORE_WEIGHTS.heat +
      breakdown.momentum * HOT_TOPIC_SCORE_WEIGHTS.momentum +
      breakdown.platformFit * HOT_TOPIC_SCORE_WEIGHTS.platformFit +
      breakdown.differentiation * HOT_TOPIC_SCORE_WEIGHTS.differentiation +
      breakdown.emotion * HOT_TOPIC_SCORE_WEIGHTS.emotion +
      breakdown.accountFit * HOT_TOPIC_SCORE_WEIGHTS.accountFit,
  );

  const fetchedMs = Date.parse(input.fetchedAt);
  const fresh = Number.isFinite(fetchedMs) && input.now.getTime() - fetchedMs <= 30 * 60 * 1000;
  let confidence: HotTopicConfidence;
  if (hasNiche && input.hasPreviousSnapshot && input.hot !== null && fresh) {
    confidence = "high";
  } else if (input.hasPreviousSnapshot || fresh) {
    confidence = "medium";
  } else {
    confidence = "low";
  }
  if (!hasNiche && confidence === "high") confidence = "medium";

  const reasons: string[] = ["基于榜单排名与历史快照，未含账号历史表现数据"];
  if (!hasNiche) reasons.push("未提供账号方向，账号契合度按中性值计");
  if (!input.hasPreviousSnapshot) reasons.push("暂无对比基准快照，势头判断较弱");
  if (!fresh) reasons.push("榜单数据已超过 30 分钟");

  return { total, breakdown, confidence, confidenceReason: reasons.join("；") };
}

// ---------------------------------------------------------------------------
// 保存入参校验：只接受契约字段，标签类字段一律按枚举重算，防止伪造。
// ---------------------------------------------------------------------------

const PLATFORM_SET = new Set<string>(HOT_TOPIC_PLATFORMS);
const VERDICT_SET = new Set<string>(["recommend", "format", "caution"]);
const LIFECYCLE_SET = new Set<string>(["new", "rising", "burst", "steady", "fading"]);
const CONFIDENCE_SET = new Set<string>(["high", "medium", "low"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedText(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(min, Math.min(max, Math.round(value)))
    : fallback;
}

/** 把客户端传回的 HotTopic 清洗成可信对象；不合格返回 null。 */
export function sanitizeHotTopicInput(value: unknown, now: Date): HotTopic | null {
  if (!isRecord(value)) return null;
  const platform = value.platform;
  const title = boundedText(value.title, 300);
  if (typeof platform !== "string" || !PLATFORM_SET.has(platform) || !title) return null;
  const typedPlatform = platform as HotTopicPlatform;

  let url = boundedText(value.url, 2000);
  if (url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    } catch {
      return null;
    }
  }

  const verdict = (typeof value.verdict === "string" && VERDICT_SET.has(value.verdict)
    ? value.verdict
    : judgeHotTopic(title, null).verdict) as HotTopicVerdict;
  const lifecycle = (typeof value.lifecycle === "string" && LIFECYCLE_SET.has(value.lifecycle)
    ? value.lifecycle
    : "steady") as HotTopicLifecycle;
  const hot =
    typeof value.hot === "number" && Number.isFinite(value.hot) && value.hot >= 0
      ? Math.round(value.hot)
      : null;
  const scoreRaw = isRecord(value.score) ? value.score : {};
  const breakdownRaw = isRecord(scoreRaw.breakdown) ? scoreRaw.breakdown : {};
  const breakdown = {
    heat: clampScore(boundedInt(breakdownRaw.heat, 50, 0, 100)),
    momentum: clampScore(boundedInt(breakdownRaw.momentum, 50, 0, 100)),
    platformFit: clampScore(boundedInt(breakdownRaw.platformFit, 50, 0, 100)),
    differentiation: clampScore(boundedInt(breakdownRaw.differentiation, 50, 0, 100)),
    emotion: clampScore(boundedInt(breakdownRaw.emotion, 50, 0, 100)),
    accountFit: clampScore(boundedInt(breakdownRaw.accountFit, 50, 0, 100)),
  };
  const total = clampScore(
    breakdown.heat * HOT_TOPIC_SCORE_WEIGHTS.heat +
      breakdown.momentum * HOT_TOPIC_SCORE_WEIGHTS.momentum +
      breakdown.platformFit * HOT_TOPIC_SCORE_WEIGHTS.platformFit +
      breakdown.differentiation * HOT_TOPIC_SCORE_WEIGHTS.differentiation +
      breakdown.emotion * HOT_TOPIC_SCORE_WEIGHTS.emotion +
      breakdown.accountFit * HOT_TOPIC_SCORE_WEIGHTS.accountFit,
  );
  const fetchedAtRaw = boundedText(value.fetchedAt, 64);
  const fetchedAt = Number.isFinite(Date.parse(fetchedAtRaw))
    ? new Date(Date.parse(fetchedAtRaw)).toISOString()
    : now.toISOString();
  const previousRank =
    typeof value.previousRank === "number" && Number.isSafeInteger(value.previousRank) && value.previousRank > 0
      ? value.previousRank
      : null;
  const rank = boundedInt(value.rank, 1, 1, 1000);

  return {
    id: hotTopicId(typedPlatform, title),
    platform: typedPlatform,
    platformName: HOT_TOPIC_PLATFORM_NAMES[typedPlatform],
    rank,
    title,
    url,
    hot,
    hotLabel: boundedText(value.hotLabel, 32) || formatHotLabel(hot),
    tag: boundedText(value.tag, 32) || null,
    verdict,
    verdictLabel: HOT_TOPIC_VERDICT_LABELS[verdict],
    angle: boundedText(value.angle, 300) || judgeHotTopic(title, null).angle,
    category: boundedText(value.category, 64) || null,
    lifecycle,
    lifecycleLabel: HOT_TOPIC_LIFECYCLE_LABELS[lifecycle],
    rankDelta: previousRank === null ? null : previousRank - rank,
    previousRank,
    score: {
      total,
      breakdown,
      confidence: (typeof scoreRaw.confidence === "string" && CONFIDENCE_SET.has(scoreRaw.confidence)
        ? scoreRaw.confidence
        : "low") as HotTopicConfidence,
      confidenceReason:
        boundedText(scoreRaw.confidenceReason, 200) ||
        "基于榜单排名与历史快照，未含账号历史表现数据",
    },
    fetchedAt,
  };
}

// ---------------------------------------------------------------------------
// 服务层用例
// ---------------------------------------------------------------------------

export interface HotTopicsServiceOptions {
  enabled: boolean;
  research?: TopicResearchPort;
  now?: () => Date;
}

export class HotTopicsService {
  private readonly now: () => Date;

  constructor(
    private readonly repository: HotTopicsRepository,
    private readonly source: HotTopicsSourcePort,
    private readonly options: HotTopicsServiceOptions,
  ) {
    this.now = options.now ?? (() => new Date());
  }

  get enabled(): boolean {
    return this.options.enabled;
  }

  private assertEnabled(): void {
    if (!this.options.enabled) {
      throw new HotTopicsError(503, "今日爆款选题功能未启用");
    }
  }

  /**
   * 刷新全部平台榜单。单平台失败保留其旧快照并记录归一化原因，
   * 绝不让整轮刷新失败。force=false 时受 10 分钟名额保护，未抢到返回 null；
   * force=true（内部手动刷新）无条件抓取，行为不变。
   */
  async refresh(force: boolean): Promise<HotTopicsRefreshSummary | null> {
    this.assertEnabled();
    const now = this.now();
    const claimed = await this.repository.claimRefresh(
      now.toISOString(),
      HOT_TOPIC_REFRESH_MIN_INTERVAL_MS,
      force,
    );
    if (!claimed) return null;

    const results = await this.source.fetchBoards();
    const refreshed: HotTopicsRefreshSummary["refreshed"] = [];
    let anyOk = false;
    for (const result of results) {
      if (!result.ok) {
        console.warn("hot-topics.refresh.platform_failed", {
          platform: result.platform,
          error: result.error,
        });
        refreshed.push({ platform: result.platform, ok: false, count: 0, error: result.error });
        continue;
      }
      try {
        const items = dedupeItems(result.board.items);
        await this.repository.saveSnapshot(result.board, items);
        anyOk = true;
        refreshed.push({ platform: result.platform, ok: true, count: items.length });
      } catch (error) {
        const reason = error instanceof Error ? error.message.slice(0, 200) : "snapshot save failed";
        console.warn("hot-topics.refresh.snapshot_failed", {
          platform: result.platform,
          error: reason,
        });
        refreshed.push({ platform: result.platform, ok: false, count: 0, error: reason });
      }
    }
    if (anyOk) {
      await this.repository.markRefreshSuccess(this.now().toISOString());
      await this.repository.pruneSnapshots(
        new Date(this.now().getTime() - HOT_TOPIC_SNAPSHOT_RETENTION_MS).toISOString(),
      );
    }
    return { refreshed, generatedAt: this.now().toISOString() };
  }

  /** 定时任务入口（每分钟触发）：未启用直接跳过；名额保护保证每 10 分钟至多抓一次。 */
  async refreshIfDue(): Promise<void> {
    if (!this.options.enabled) return;
    try {
      await this.refresh(false);
    } catch (error) {
      console.warn("hot-topics.refresh.scheduled_failed", {
        error: error instanceof Error ? error.message.slice(0, 200) : "unknown error",
      });
    }
  }

  async boards(query: HotTopicsQuery): Promise<{ boards: HotTopicsBoardView[]; generatedAt: string }> {
    this.assertEnabled();
    await this.ensureFresh();
    const snapshots = await this.repository.latestAndBaselineSnapshots();
    const perBoardLimit = Math.max(1, Math.min(MAX_ITEMS_PER_BOARD, query.limit ?? 20));
    const boards: HotTopicsBoardView[] = [];
    for (const platform of HOT_TOPIC_PLATFORMS) {
      if (platform === "bluesky" || EDITORIAL_SOURCES.has(platform) || (query.platform && query.platform !== platform)) continue;
      const pair = snapshots.get(platform);
      if (!pair || pair.length === 0) continue;
      const items = this.buildTopics(pair, query.niche)
        .filter((topic) => !query.verdict || topic.verdict === query.verdict)
        .slice(0, perBoardLimit);
      boards.push({
        platform,
        platformName: HOT_TOPIC_PLATFORM_NAMES[platform],
        boardName: pair[0].boardName,
        fetchedAt: pair[0].fetchedAt,
        items,
      });
    }
    return { boards, generatedAt: this.now().toISOString() };
  }

  /** 内部查询：跨平台扁平列表，按总分降序（同分按排名）。 */
  async queryFlat(query: HotTopicsQuery, owner: number) {
    this.assertEnabled();
    await this.ensureFresh();
    const snapshots = await this.repository.latestAndBaselineSnapshots();
    const limit = Math.max(1, Math.min(20, query.limit ?? 5));
    const topics: HotTopic[] = [];
    for (const platform of HOT_TOPIC_PLATFORMS) {
      if (platform === "bluesky" || EDITORIAL_SOURCES.has(platform) || (query.platform && query.platform !== platform)) continue;
      const pair = snapshots.get(platform);
      if (!pair || pair.length === 0) continue;
      topics.push(...this.buildTopics(pair, query.niche));
    }
    const terms = query.topic?.normalize("NFKC").toLowerCase()
      .replace(/人工智能|(?<![a-z0-9])ai(?![a-z0-9])/gu, " ai ").trim().split(/\s+/);
    const now = this.now().getTime();
    const candidates = topics.filter(t => {
      if (query.verdict && t.verdict !== query.verdict) return false;
      const fetched = Date.parse(t.fetchedAt);
      return fetched <= now && boardDay(fetched) === boardDay(now) && Boolean(t.url);
    });
    const matches = (title: string, category: string | null = null) => !terms || matchesSubject({ title, category }, terms);
    const generatedAt = this.now().toISOString();
    const coverage = HOT_TOPIC_PLATFORMS.filter(p => p !== "bluesky" && !EDITORIAL_SOURCES.has(p) && (!query.platform || p === query.platform)).map(platform => {
      const board = snapshots.get(platform)?.[0];
      const time = Date.parse(board?.fetchedAt ?? "");
      return { platform, board: board?.boardName, fetchedAt: board?.fetchedAt,
        status: !board ? "missing" : time > now || boardDay(time) !== boardDay(now) ? "outdated"
          : now - time > HOT_TOPIC_STALE_AFTER_MS ? "cached" : "current" };
    });
    if (this.options.research) {
      // Preserve product names and multi-term constraints even under semantic reranking.
      const semantic = Boolean(terms?.length === 1 && !/^(?:chatgpt|openai|deepseek|claude|gemini|gpt|qwen)$/i.test(terms[0]));
      const news = [...EDITORIAL_SOURCES].flatMap(p => {
        if (query.platform && !(query.platform === "zhihu" && p === "zhihudaily")) return [];
        const board = snapshots.get(p)?.[0];
        if (!board || boardDay(Date.parse(board.fetchedAt)) !== boardDay(now) || Date.parse(board.fetchedAt) > now) return [];
        return board.items.filter(item => item.url && (!item.evidence || now - Date.parse(item.evidence.publishedAt) <= 7*86400000))
          .map(item => ({title:item.title, url:item.url, source:board.boardName, publishedAt:item.evidence?.publishedAt, fetchedAt:board.fetchedAt}));
      });
      const sky = snapshots.get("bluesky")?.[0];
      const samples = !query.platform && sky && boardDay(Date.parse(sky.fetchedAt)) === boardDay(now)
        ? sky.items.flatMap(i => i.evidence ? [{ ...i.evidence, title:i.title, url:i.url, platform:"bluesky",
          observedAt:sky.fetchedAt, comments:[] }] : []) : [];
      const { ranked, evidence, embeddings } = await researchTopics(this.options.research, owner, now, query.topic ?? "",
        candidates, matches, semantic, query.platform, news, samples);
      const events = clusterEvents(ranked, embeddings).sort(({rows:a},{rows:b}) =>
        Number(a.some(r => r.t.verdict === "caution")) - Number(b.some(r => r.t.verdict === "caution"))
        || b.length-a.length || b[0].rankScore-a[0].rankScore).slice(0, limit);
      const selected = events.map(group => group.rows[0]);
      const crossPlatform = events.filter(group => group.rows.length > 1).map(({rows,kind}) => ({
        id: rows[0].t.id, kind, sources: rows.map(({t}) => ({ platform: t.platform, rank: t.rank,
          title: t.title, url: t.url, fetchedAt: t.fetchedAt, lifecycle: t.lifecycle, verdict: t.verdict })),
      }));
      return { topics: selected.map(row => row.t), generatedAt, research: { ...evidence, coverage, crossPlatform,
        ranking: selected.map(({ t, history, similarity }) => ({ id: t.id, history, similarity, match: matches(t.title, t.category) ? "keyword" : "semantic" })) } };
    }
    const filtered = candidates.filter(t => matches(t.title, t.category))
      .sort((a, b) => b.score.total - a.score.total || a.rank - b.rank)
      .slice(0, limit);
    return { topics: filtered, generatedAt };
  }

  async save(
    ownerId: number,
    rawTopic: unknown,
  ): Promise<{ saved: true; alreadySaved: boolean; topic: HotTopic }> {
    this.assertEnabled();
    const topic = sanitizeHotTopicInput(rawTopic, this.now());
    if (!topic) throw new HotTopicsError(400, "选题内容格式不正确");
    const { row, alreadySaved } = await this.repository.saveTopic(
      ownerId,
      topic,
      normalizeHotTopicTitle(topic.title),
      this.now().toISOString(),
    );
    return {
      saved: true,
      alreadySaved,
      topic: { ...row.topic, savedId: row.id },
    };
  }

  async listSaved(ownerId: number): Promise<{ topics: HotTopic[] }> {
    this.assertEnabled();
    const rows = await this.repository.listSaved(ownerId, MAX_SAVED_LIST);
    return { topics: rows.map((row) => ({ ...row.topic, savedId: row.id })) };
  }

  /**
   * 删除保存的选题。id 优先是保存结果 / 列表里返回的 savedId（数字）；
   * 也接受话题去重键 platform:normalizedTitle，方便前端只有 topic.id 时删除。
   */
  async deleteSaved(ownerId: number, id: string): Promise<{ deleted: true }> {
    this.assertEnabled();
    let deleted = false;
    if (/^[1-9]\d{0,17}$/.test(id)) {
      deleted = await this.repository.deleteSaved(ownerId, Number(id));
    } else {
      const separator = id.indexOf(":");
      const platform = separator > 0 ? id.slice(0, separator) : "";
      const normalizedTitle = separator > 0 ? id.slice(separator + 1) : "";
      if ((HOT_TOPIC_PLATFORMS as readonly string[]).includes(platform) && normalizedTitle) {
        deleted = await this.repository.deleteSavedByKey(
          ownerId,
          platform as HotTopicPlatform,
          normalizedTitle,
        );
      }
    }
    if (!deleted) throw new HotTopicsError(404, "保存的选题不存在");
    return { deleted: true };
  }

  /**
   * 查询前的新鲜度保障：无快照或最新快照超过 HOT_TOPIC_STALE_AFTER_MS 时
   * 尝试一次刷新；10 分钟内的数据直接查库，不发抓取请求。
   * 刷新受 10 分钟名额保护（并发查询只有一个真正抓取），
   * 且失败不影响查询（返回旧数据）。
   */
  private async ensureFresh(): Promise<void> {
    try {
      const latestFetchedAt = await this.repository.latestSnapshotFetchedAt();
      const latestMs = latestFetchedAt ? Date.parse(latestFetchedAt) : NaN;
      if (!Number.isFinite(latestMs) || this.now().getTime() - latestMs > HOT_TOPIC_STALE_AFTER_MS) {
        await this.refresh(false);
      }
    } catch (error) {
      console.warn("hot-topics.ensure_fresh_failed", {
        error: error instanceof Error ? error.message.slice(0, 200) : "unknown error",
      });
    }
  }

  /** pair = [最新快照, 对比基准快照?]；基准约 1 小时前（不够旧时为上一轮）。 */
  private buildTopics(pair: StoredHotTopicSnapshot[], niche: string | undefined): HotTopic[] {
    const [latest, previous] = pair;
    const baseline = previous?.boardName === latest.boardName ? previous : undefined;
    const baselineByTitle = new Map<string, StoredHotTopicItem>();
    for (const item of baseline?.items ?? []) {
      baselineByTitle.set(item.normalizedTitle, item);
    }
    const now = this.now();
    return [...latest.items]
      .sort((a, b) => a.rank - b.rank)
      .map((item) => {
        const baselineItem = baselineByTitle.get(item.normalizedTitle) ?? null;
        const previousRank = baselineItem ? baselineItem.rank : null;
        const lifecycle = computeLifecycle({
          rank: item.rank,
          previousRank,
          hasPreviousSnapshot: Boolean(baseline),
          hot: item.hot,
          previousHot: baselineItem?.hot ?? null,
        });
        const judgement = judgeHotTopic(item.title, item.category);
        const rankDelta = previousRank === null ? null : previousRank - item.rank;
        return {
          id: `${latest.platform}:${item.normalizedTitle}`,
          platform: latest.platform,
          platformName: HOT_TOPIC_PLATFORM_NAMES[latest.platform],
          rank: item.rank,
          title: item.title,
          ...(item.evidence ? { evidence: item.evidence } : {}),
          url: item.url,
          hot: item.hot,
          hotLabel: item.hotLabel || formatHotLabel(item.hot),
          tag: item.tag,
          verdict: judgement.verdict,
          verdictLabel: HOT_TOPIC_VERDICT_LABELS[judgement.verdict],
          angle: judgement.angle,
          category: item.category,
          lifecycle,
          lifecycleLabel: HOT_TOPIC_LIFECYCLE_LABELS[lifecycle],
          rankDelta,
          previousRank,
          score: scoreHotTopic({
            platform: latest.platform,
            rank: item.rank,
            boardSize: latest.items.length,
            title: item.title,
            category: item.category,
            angle: judgement.angle,
            verdict: judgement.verdict,
            lifecycle,
            rankDelta,
            hot: item.hot,
            niche,
            hasPreviousSnapshot: Boolean(baseline),
            fetchedAt: latest.fetchedAt,
            now,
          }),
          fetchedAt: latest.fetchedAt,
        } satisfies HotTopic;
      });
  }
}

/** 按归一化标题去重（保留排名靠前者），并截断到单榜上限。 */
export function dedupeItems(items: RawHotTopicItem[]): StoredHotTopicItem[] {
  const seen = new Set<string>();
  const result: StoredHotTopicItem[] = [];
  for (const item of [...items].sort((a, b) => a.rank - b.rank)) {
    const normalizedTitle = normalizeHotTopicTitle(item.title);
    if (!normalizedTitle || seen.has(normalizedTitle)) continue;
    seen.add(normalizedTitle);
    result.push({ ...item, normalizedTitle });
    if (result.length >= MAX_ITEMS_PER_BOARD) break;
  }
  return result;
}
