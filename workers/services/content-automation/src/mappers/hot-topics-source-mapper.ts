import { blueskySamples, discoverSources } from "./topic-discovery-mapper.js";
import type {
  HotTopicPlatform,
  HotTopicSourceResult,
  HotTopicsSourcePort,
  RawHotTopicBoard,
  RawHotTopicItem,
} from "../interfaces/hot-topics.js";

/**
 * 热榜抓取 adapter（可替换）。
 *
 * 来源与风险（务必先读）：小红书 / 抖音 / 微博默认来自第三方聚合 JSON
 * （solarhell/hot-search-crawler 的 GitHub Pages 产物），其免责声明明确：
 * 榜单数据归各平台所有、不得用于商业用途。B站 / 头条为平台公开接口，
 * 同样未获得商用授权。因此：
 * - 功能默认关闭，开启即代表运营方已评估该风险；
 * - 正式商用前应把本 adapter 换成已获授权的数据源实现（同一端口），
 *   或通过 HOT_TOPICS_AGGREGATOR_URL 指向自有合规聚合服务；
 * - 本 adapter 只做只读抓取、带超时、单平台失败不影响其他平台，
 *   且不回传上游响应体，只回传归一化失败原因。
 */

export const DEFAULT_HOT_TOPICS_AGGREGATOR_URL =
  "https://solarhell.github.io/hot-search-crawler/latest.json";
const BILIBILI_POPULAR_URL =
  "https://api.bilibili.com/x/web-interface/popular?ps=20&pn=1";
const TOUTIAO_HOT_BOARD_URL =
  "https://www.toutiao.com/hot-event/hot-board/?origin=toutiao_pc";
const DEFAULT_TIMEOUT_MS = 8_000;
const AGGREGATOR_PLATFORMS: HotTopicPlatform[] = ["xiaohongshu", "douyin", "weibo"];

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface HttpHotTopicsSourceOptions {
  aggregatorUrl?: string;
  xBearer?: string;
  xWoeid?: string;
  youtubeKey?: string;
  youtubeRegion?: string;
  fetchFn?: FetchFn;
  timeoutMs?: number;
  now?: () => Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown, max = 300): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/** 解析热度：数字直通；"947.5万" / "1.2亿" / "12345" 等字符串换算成整数。 */
export function parseHotValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.round(value);
  }
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[,，\s]/g, "");
  const match = /^([\d.]+)(万|亿|w|k)?$/i.exec(cleaned);
  if (!match) return null;
  const base = Number(match[1]);
  if (!Number.isFinite(base)) return null;
  const unit = match[2]?.toLowerCase();
  const multiplier = unit === "亿" ? 100_000_000 : unit === "万" || unit === "w" ? 10_000 : unit === "k" ? 1_000 : 1;
  return Math.round(base * multiplier);
}

/** 解析 fetched_at：ISO 字符串 / 秒 / 毫秒时间戳都接受；无效回退到 now。 */
export function parseFetchedAt(value: unknown, now: Date): string {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value < 10_000_000_000 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return now.toISOString();
}

function aggregatorPlatform(raw: unknown): HotTopicPlatform | null {
  const value = text(raw, 64).toLowerCase();
  if (!value) return null;
  if (value.includes("小红书") || value.includes("xiaohongshu") || value === "xhs" || value.includes("rednote")) {
    return "xiaohongshu";
  }
  if (value === "x" || value === "twitter") return "x";
  if (value === "zhihu" || value === "知乎" || value === "知乎热榜") return "zhihu";
  if (value === "youtube") return "youtube";
  if (value.includes("抖音") || value.includes("douyin")) return "douyin";
  if (value.includes("微博") || value.includes("weibo")) return "weibo";
  return null;
}

function parseAggregatorItem(raw: unknown, fallbackRank: number): RawHotTopicItem | null {
  if (!isRecord(raw)) return null;
  const title = text(raw.title ?? raw.name, 300);
  if (!title) return null;
  const rankRaw = raw.rank ?? raw.index ?? raw.position;
  const rank =
    typeof rankRaw === "number" && Number.isSafeInteger(rankRaw) && rankRaw > 0
      ? rankRaw
      : fallbackRank;
  const hot = parseHotValue(raw.hot ?? raw.hot_value ?? raw.hotValue ?? raw.heat ?? raw.score);
  return {
    rank,
    title,
    url: text(raw.url ?? raw.link ?? raw.href, 2000),
    hot,
    hotLabel: text(raw.hot_text ?? raw.hotText ?? raw.hot_label, 32),
    tag: text(raw.tag ?? raw.label, 32) || null,
    category: text(raw.category, 64) || null,
  };
}

/**
 * 解析聚合源 JSON：{ boards: [{ platform, name, ok, fetched_at, items: [...] }] }。
 * 对字段缺失 / 别名 / boards 为对象映射等情况做容错；缺失或 ok=false 的平台
 * 返回失败结果（保留旧快照），不抛错。
 */
export function parseAggregatorBoards(payload: unknown, now: Date): HotTopicSourceResult[] {
  const root = isRecord(payload) ? payload : {};
  let boardsRaw: unknown[] = [];
  if (Array.isArray(root.boards)) {
    boardsRaw = root.boards;
  } else if (isRecord(root.boards)) {
    boardsRaw = Object.entries(root.boards).map(([platform, board]) =>
      isRecord(board) ? { platform, ...board } : board,
    );
  } else if (Array.isArray(root.data)) {
    boardsRaw = root.data;
  }

  const byPlatform = new Map<HotTopicPlatform, HotTopicSourceResult>();
  for (const rawBoard of boardsRaw) {
    if (!isRecord(rawBoard)) continue;
    const platform = aggregatorPlatform(rawBoard.platform ?? rawBoard.name ?? rawBoard.key);
    if (!platform || byPlatform.has(platform)) continue;
    if (platform === "zhihu") {
      const timestamp = rawBoard.fetched_at ?? rawBoard.fetchedAt;
      if (!timestamp || Date.parse(parseFetchedAt(timestamp, new Date(0))) <= 0) continue;
    }
    if (rawBoard.ok === false) {
      byPlatform.set(platform, {
        platform,
        ok: false,
        error: text(rawBoard.error, 200) || "aggregator board not ok",
      });
      continue;
    }
    const itemsRaw = Array.isArray(rawBoard.items)
      ? rawBoard.items
      : Array.isArray(rawBoard.list)
        ? rawBoard.list
        : [];
    const items = itemsRaw
      .map((item, index) => parseAggregatorItem(item, index + 1))
      .filter((item): item is RawHotTopicItem => item !== null);
    if (items.length === 0) {
      byPlatform.set(platform, { platform, ok: false, error: "aggregator board empty" });
      continue;
    }
    byPlatform.set(platform, {
      platform,
      ok: true,
      board: {
        platform,
        boardName: text(rawBoard.name ?? rawBoard.board_name ?? rawBoard.boardName, 64),
        fetchedAt: parseFetchedAt(rawBoard.fetched_at ?? rawBoard.fetchedAt, now),
        items,
      },
    });
  }

  const extras = (["x", "youtube", "zhihu"] as const).filter(p => byPlatform.has(p));
  return [...AGGREGATOR_PLATFORMS, ...extras].map(
    (platform) =>
      byPlatform.get(platform) ?? {
        platform,
        ok: false as const,
        error: "aggregator board missing",
      },
  );
}

/** 解析 B站热门：data.list[]（title / bvid / short_link_v2 / stat.view / tname）。 */
export function parseBilibiliBoard(payload: unknown, now: Date): RawHotTopicBoard {
  const root = isRecord(payload) ? payload : {};
  const data = isRecord(root.data) ? root.data : {};
  const list = Array.isArray(data.list) ? data.list : [];
  const items: RawHotTopicItem[] = [];
  list.forEach((raw, index) => {
    if (!isRecord(raw)) return;
    const title = text(raw.title, 300);
    if (!title) return;
    const bvid = text(raw.bvid, 64);
    const stat = isRecord(raw.stat) ? raw.stat : {};
    items.push({
      rank: index + 1,
      title,
      url: text(raw.short_link_v2 ?? raw.short_link, 2000) ||
        (bvid ? `https://www.bilibili.com/video/${bvid}` : ""),
      hot: parseHotValue(stat.view),
      hotLabel: "",
      tag: null,
      category: text(raw.tname, 64) || null,
    });
  });
  return { platform: "bilibili", boardName: "B站热门", fetchedAt: now.toISOString(), items };
}

/** 解析头条热榜：data[]（Title / Url / HotValue / Label）。 */
export function parseToutiaoBoard(payload: unknown, now: Date): RawHotTopicBoard {
  const root = isRecord(payload) ? payload : {};
  const list = Array.isArray(root.data) ? root.data : [];
  const items: RawHotTopicItem[] = [];
  list.forEach((raw, index) => {
    if (!isRecord(raw)) return;
    const title = text(raw.Title ?? raw.title, 300);
    if (!title) return;
    const label = text(raw.Label ?? raw.label, 32);
    items.push({
      rank: index + 1,
      title,
      url: text(raw.Url ?? raw.url, 2000),
      hot: parseHotValue(raw.HotValue ?? raw.hotValue ?? raw.hot),
      hotLabel: "",
      // Label 可能是数字代码，只保留可读的短文本标签。
      tag: label && !/^\d+$/.test(label) ? label : null,
      category: null,
    });
  });
  return { platform: "toutiao", boardName: "头条热榜", fetchedAt: now.toISOString(), items };
}

function normalizeFetchError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "upstream timeout";
    return `upstream fetch failed: ${error.message.slice(0, 120)}`;
  }
  return "upstream fetch failed";
}

function parseInternational(platform: "x" | "youtube", payload: unknown, now: Date, region: string): RawHotTopicBoard {
  const rows = isRecord(payload) ? payload[platform === "x" ? "data" : "items"] : null;
  const items: RawHotTopicItem[] = [];
  if (Array.isArray(rows)) for (const [i, row] of rows.slice(0, 50).entries()) {
    if (!isRecord(row)) continue;
    const snippet = isRecord(row.snippet) ? row.snippet : {};
    const stats = isRecord(row.statistics) ? row.statistics : {};
    const title = text(platform === "x" ? row.trend_name : snippet.title);
    const id = text(row.id);
    if (!title || (platform === "youtube" && !/^[a-zA-Z0-9_-]{11}$/.test(id))) continue;
    const hot = parseHotValue(platform === "x" ? row.tweet_count : stats.viewCount);
    items.push({ title, rank: i + 1, hot, tag: null, category: null,
      hotLabel: hot === null ? "" : `${hot}${platform === "x" ? " 帖子" : " 播放"}`,
      url: platform === "x" ? `https://x.com/search?q=${encodeURIComponent(title)}` : `https://www.youtube.com/watch?v=${id}` });
  }
  return { platform, boardName: platform === "x" ? `X 趋势 WOEID ${region}` : `YouTube mostPopular ${region}`,
    fetchedAt: now.toISOString(), items };
}

export class HttpHotTopicsSource implements HotTopicsSourcePort {
  private readonly aggregatorUrl: string;
  private readonly fetchFn: FetchFn;
  private readonly timeoutMs: number;
  private readonly now: () => Date;

  constructor(private readonly options: HttpHotTopicsSourceOptions = {}) {
    this.aggregatorUrl = options.aggregatorUrl?.trim() || DEFAULT_HOT_TOPICS_AGGREGATOR_URL;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date());
  }

  async fetchBoards(): Promise<HotTopicSourceResult[]> {
    const { xBearer, youtubeKey } = this.options;
    const region = this.options.youtubeRegion?.trim().toUpperCase() || "US";
    const woeid = this.options.xWoeid?.trim() || "1";
    const deadline = AbortSignal.timeout(this.timeoutMs);
    const [aggregator, bilibili, toutiao, x, youtube, hn, discovery, bluesky] = await Promise.all([
      this.fetchAggregator(),
      this.fetchBilibili(),
      this.fetchSingle("toutiao", TOUTIAO_HOT_BOARD_URL, parseToutiaoBoard),
      xBearer && /^\d{1,12}$/.test(woeid) ? this.fetchSingle("x",
        `https://api.x.com/2/trends/by/woeid/${woeid}?max_trends=50&trend.fields=trend_name,tweet_count`,
        (data, now) => parseInternational("x", data, now, woeid), { authorization: `Bearer ${xBearer}` }) : null,
      youtubeKey && /^[A-Z]{2}$/.test(region) ? this.fetchSingle("youtube",
        `https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics&chart=mostPopular&regionCode=${region}&maxResults=50`,
        (data, now) => parseInternational("youtube", data, now, region), { "x-goog-api-key": youtubeKey }) : null,
      this.fetchHackerNews(),
      discoverSources(this.fetchFn, this.timeoutMs, this.now),
      blueskySamples(url => this.fetchJson(url, undefined, deadline), this.now()),
    ]);
    const results = new Map([...aggregator, bilibili, toutiao, hn, ...discovery, bluesky].map(r => [r.platform, r]));
    for (const direct of [x, youtube]) {
      if (direct && (direct.ok || !results.get(direct.platform)?.ok)) results.set(direct.platform, direct);
    }
    return [...results.values()];
  }

  private async fetchBilibili(): Promise<HotTopicSourceResult> {
    const deadline = AbortSignal.timeout(this.timeoutMs);
    try {
      const payload = await this.fetchJson(BILIBILI_POPULAR_URL, undefined, deadline);
      const board = parseBilibiliBoard(payload, this.now());
      if (!board.items.length) throw new Error();
      const rows = isRecord(payload) && isRecord(payload.data) && Array.isArray(payload.data.list) ? payload.data.list : [];
      const authors = new Map<number, RawHotTopicItem[]>();
      for (const item of board.items) {
        const row = rows[item.rank-1];
        const mid = row?.owner?.mid, likes = row?.stat?.like, date = row?.pubdate;
        if (!Number.isSafeInteger(mid) || mid <= 0 || !Number.isSafeInteger(likes) || likes < 100
          || !Number.isSafeInteger(date) || date <= 0 || date * 1000 > this.now().getTime()) continue;
        item.evidence = { likes, publishedAt: new Date(date * 1000).toISOString(), authorUrl: `https://space.bilibili.com/${mid}` };
        const items = authors.get(mid) ?? [];
        items.push(item);
        authors.set(mid, items);
      }
      // Rotate the sample; follower failures must not discard the video chart.
      const queue = [...authors];
      const offset = Math.floor(this.now().getTime()/600000)*8 % (queue.length || 1);
      const sample = [...queue.slice(offset), ...queue.slice(0,offset)].slice(0,8);
      const worker = async () => {
        while (sample.length && !deadline.aborted) {
          const [mid, items] = sample.shift()!;
          const stats = await this.fetchJson(`https://api.bilibili.com/x/relation/stat?vmid=${mid}`, undefined, deadline).catch(() => null);
          if (!isRecord(stats) || stats.code !== 0 || !isRecord(stats.data) || stats.data.mid !== mid) continue;
          const n = stats.data.follower;
          if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) {
            for (const item of items) if (item.evidence) item.evidence.followers = n;
          }
        }
      };
      await Promise.all([worker(),worker()]);
      return { platform: "bilibili", ok: true, board };
    } catch {
      return { platform: "bilibili", ok: false, error: "Bilibili unavailable" };
    }
  }

  // Keep upstream positions even when individual items are unavailable. Limit fan-out per refresh.
  private async fetchHackerNews(): Promise<HotTopicSourceResult> {
    const base = "https://hacker-news.firebaseio.com/v0";
    const platform = "hackernews";
    try {
      const deadline = AbortSignal.timeout(this.timeoutMs);
      const ids = await this.fetchJson(`${base}/topstories.json`, undefined, deadline);
      if (!Array.isArray(ids)) throw new Error("invalid list");
      const items: RawHotTopicItem[] = [];
      const queue = ids.slice(0, 12).map((id, index) => ({ id, rank: index + 1 }));
      const worker = async () => {
        while (queue.length && !deadline.aborted) {
          const { id, rank } = queue.shift()!;
          if (!Number.isSafeInteger(id) || id <= 0) continue;
          const row = await this.fetchJson(`${base}/item/${id}.json`, undefined, deadline).catch(() => null);
          if (!isRecord(row) || row.id !== id || row.type !== "story" || row.deleted || row.dead || !text(row.title)) continue;
          const hot = parseHotValue(row.score);
          items.push({ title: text(row.title), rank, hot, tag: null, category: null,
            hotLabel: hot === null ? "" : `${hot} points`, url: `https://news.ycombinator.com/item?id=${id}` });
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      if (!items.length) throw new Error("empty list");
      return { platform, ok: true, board: { platform, boardName: "Hacker News Top Stories",
        fetchedAt: this.now().toISOString(), items: items.sort((a,b) => a.rank-b.rank) } };
    } catch {
      return { platform, ok: false, error: "Hacker News unavailable" };
    }
  }

  private async fetchAggregator(): Promise<HotTopicSourceResult[]> {
    try {
      const payload = await this.fetchJson(this.aggregatorUrl);
      return parseAggregatorBoards(payload, this.now());
    } catch (error) {
      const reason = normalizeFetchError(error);
      return AGGREGATOR_PLATFORMS.map((platform) => ({
        platform,
        ok: false as const,
        error: reason,
      }));
    }
  }

  private async fetchSingle(
    platform: HotTopicPlatform,
    url: string,
    parse: (payload: unknown, now: Date) => RawHotTopicBoard,
    headers?: Record<string, string>,
  ): Promise<HotTopicSourceResult> {
    try {
      const payload = await this.fetchJson(url, headers);
      const board = parse(payload, this.now());
      if (board.items.length === 0) {
        return { platform, ok: false, error: "upstream board empty" };
      }
      return { platform, ok: true, board };
    } catch (error) {
      return { platform, ok: false, error: normalizeFetchError(error) };
    }
  }

  private async fetchJson(url: string, headers?: Record<string, string>, deadline?: AbortSignal): Promise<unknown> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("hot topics source url is invalid");
    }
    if (
      parsed.protocol !== "https:" &&
      parsed.hostname !== "localhost" &&
      parsed.hostname !== "127.0.0.1"
    ) {
      throw new Error("hot topics source url must use HTTPS");
    }
    const response = await this.fetchFn(parsed.toString(), {
      method: "GET",
      headers: {
        ...headers,
        accept: "application/json",
        "user-agent": "DinQorAI-HotTopics/1.0 (+https://dinqor.workers.dev)",
      },
      redirect: headers ? "error" : "follow",
      signal: deadline ?? AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`upstream HTTP ${response.status}`);
    }
    return (await response.json()) as unknown;
  }
}
