import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { handleHotTopicsRequest } from "../.test-build/controllers/hot-topics-controller.js";
import { topicResearch } from "../.test-build/mappers/topic-research-mapper.js";
import { D1HotTopicsMapper } from "../.test-build/mappers/d1-hot-topics-mapper.js";
import {
  HttpHotTopicsSource,
  parseAggregatorBoards,
  parseBilibiliBoard,
  parseHotValue,
  parseToutiaoBoard,
} from "../.test-build/mappers/hot-topics-source-mapper.js";
import {
  HOT_TOPIC_REFRESH_MIN_INTERVAL_MS,
  HOT_TOPIC_STALE_AFTER_MS,
  HotTopicsService,
  accountFitScore,
  computeLifecycle,
  dedupeItems,
  formatHotLabel,
  judgeHotTopic,
  normalizeHotTopicTitle,
  scoreHotTopic,
} from "../.test-build/services/hot-topics-service.js";

const NOW = new Date("2026-12-14T03:00:00.000Z");

/** 用真实 SQLite 跑 0024 迁移，再包成 D1Binding 形状测 mapper。 */
function testDb(seed) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../migrations/0024_hot_topics.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../migrations/0025_hot_topic_evidence.sql", import.meta.url), "utf8"));
  sqlite.exec(readFileSync(new URL("../migrations/0026_hot_topic_compact.sql", import.meta.url), "utf8"));
  if (seed) {
    sqlite.exec(readFileSync(new URL("../migrations/0001_publishing.sql", import.meta.url), "utf8"));
    sqlite.exec("INSERT INTO blog_category(id,name) VALUES ('c','test')");
    seed(sqlite);
  }
  const wrap = (sql) => {
    let values = [];
    const statement = {
      bind(...bound) { values = bound; return statement; },
      async first() { return sqlite.prepare(sql).get(...values) ?? null; },
      async all() { return { results: sqlite.prepare(sql).all(...values) }; },
      async run() {
        const result = sqlite.prepare(sql).run(...values);
        return { success: true, meta: { changes: Number(result.changes) } };
      },
    };
    return statement;
  };
  return {
    prepare: wrap,
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };
}

function board(platform, fetchedAt, items) {
  return { platform, boardName: `${platform}榜`, fetchedAt, items };
}
function item(rank, title, extra = {}) {
  return { rank, title, url: `https://example.com/${rank}`, hot: 1_000_000 - rank, hotLabel: "", tag: null, category: null, ...extra };
}

test("aggregator parser is tolerant and isolates per-platform failures", () => {
  const results = parseAggregatorBoards({
    boards: [
      {
        platform: "xiaohongshu", name: "小红书热搜", ok: true, fetched_at: "2026-12-14T02:00:00Z",
        items: [
          { rank: 1, title: "AI 工具效率清单", url: "https://xhs.example/1", hot: "947.5万", tag: "热" },
          { title: "无排名条目", link: "https://xhs.example/2", hot_text: "12万" },
          { rank: 3 },
        ],
      },
      { platform: "抖音", name: "抖音热榜", ok: false, error: "crawl failed" },
      // weibo 缺失
    ],
  }, NOW);
  const byPlatform = Object.fromEntries(results.map((r) => [r.platform, r]));
  assert.equal(byPlatform.xiaohongshu.ok, true);
  assert.equal(byPlatform.xiaohongshu.board.items.length, 2);
  assert.equal(byPlatform.xiaohongshu.board.items[0].hot, 9_475_000);
  assert.equal(byPlatform.xiaohongshu.board.items[1].rank, 2);
  assert.equal(byPlatform.douyin.ok, false);
  assert.equal(byPlatform.weibo.ok, false);
});

test("bilibili and toutiao parsers map platform payloads", () => {
  const bili = parseBilibiliBoard({
    data: { list: [
      { title: "实测十款效率工具", bvid: "BV1xx", short_link_v2: "https://b23.tv/abc", stat: { view: 123456 }, owner: { name: "up" }, tname: "科技" },
      { title: "无短链", bvid: "BV2yy", stat: { view: 10 }, tname: "生活" },
    ] },
  }, NOW);
  assert.equal(bili.items[0].url, "https://b23.tv/abc");
  assert.equal(bili.items[0].hot, 123456);
  assert.equal(bili.items[0].category, "科技");
  assert.equal(bili.items[1].url, "https://www.bilibili.com/video/BV2yy");

  const toutiao = parseToutiaoBoard({
    data: [
      { Title: "城市夜跑成新潮流", Url: "https://toutiao.example/1", HotValue: 987654, Label: "热" },
      { Title: "数字标签", Url: "https://toutiao.example/2", HotValue: "56万", Label: "3" },
    ],
  }, NOW);
  assert.equal(toutiao.items[0].tag, "热");
  assert.equal(toutiao.items[1].hot, 560_000);
  assert.equal(toutiao.items[1].tag, null);
});

test("hot value parsing and label formatting", () => {
  assert.equal(parseHotValue(123), 123);
  assert.equal(parseHotValue("1.2亿"), 120_000_000);
  assert.equal(parseHotValue("abc"), null);
  assert.equal(formatHotLabel(9_475_000), "947.5万");
  assert.equal(formatHotLabel(null), "");
});

test("verdict rules: caution beats format beats recommend", () => {
  assert.equal(judgeHotTopic("某地地震救援现场直击", null).verdict, "caution");
  assert.equal(judgeHotTopic("外交部回应相关政策", null).verdict, "caution");
  assert.equal(judgeHotTopic("纪念烈士纪念日活动", null).verdict, "caution");
  assert.equal(judgeHotTopic("谁懂啊这个沉浸式收纳挑战", null).verdict, "format");
  assert.equal(judgeHotTopic("保姆级新手化妆教程清单", null).verdict, "format");
  const recommend = judgeHotTopic("AI 工具如何提升写作效率", "科技");
  assert.equal(recommend.verdict, "recommend");
  assert.match(recommend.angle, /实测/);
});

test("title normalization and dedup keep the best rank", () => {
  assert.equal(normalizeHotTopicTitle(" AI 工具！效率清单 #热 "), "ai工具效率清单热");
  const deduped = dedupeItems([
    item(5, "AI 工具效率清单"),
    item(2, "AI工具效率清单！"),
    item(3, "另一条话题"),
  ]);
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].rank, 2);
});

test("lifecycle derives from rank delta and hot growth", () => {
  const base = { hasPreviousSnapshot: true, hot: null, previousHot: null };
  assert.equal(computeLifecycle({ ...base, rank: 1, previousRank: null }), "new");
  assert.equal(computeLifecycle({ ...base, rank: 2, previousRank: 12 }), "burst");
  assert.equal(computeLifecycle({ ...base, rank: 5, previousRank: 8 }), "rising");
  assert.equal(computeLifecycle({ ...base, rank: 9, previousRank: 5 }), "fading");
  assert.equal(computeLifecycle({ ...base, rank: 5, previousRank: 6 }), "steady");
  assert.equal(
    computeLifecycle({ rank: 5, previousRank: null, hasPreviousSnapshot: false, hot: null, previousHot: null }),
    "steady",
  );
  assert.equal(
    computeLifecycle({ rank: 4, previousRank: 5, hasPreviousSnapshot: true, hot: 300, previousHot: 100 }),
    "burst",
  );
});

test("score weights sum per contract and account fit needs niche", () => {
  const score = scoreHotTopic({
    platform: "xiaohongshu", rank: 1, boardSize: 20,
    title: "AI 工具效率清单：5 个实测方法", category: "科技",
    angle: "做一次真实实测", verdict: "recommend", lifecycle: "rising",
    rankDelta: 4, hot: 9_000_000, niche: "AI 工具 效率",
    hasPreviousSnapshot: true, fetchedAt: NOW.toISOString(), now: NOW,
  });
  const b = score.breakdown;
  const expected = Math.round(
    b.heat * 0.2 + b.momentum * 0.15 + b.platformFit * 0.15 +
    b.differentiation * 0.15 + b.emotion * 0.1 + b.accountFit * 0.25,
  );
  assert.equal(score.total, expected);
  assert.ok(b.accountFit > 70, `accountFit=${b.accountFit}`);
  assert.equal(score.confidence, "high");

  const noNiche = scoreHotTopic({
    platform: "xiaohongshu", rank: 1, boardSize: 20,
    title: "AI 工具效率清单", category: "科技", angle: "实测",
    verdict: "recommend", lifecycle: "rising", rankDelta: 4, hot: 9_000_000,
    niche: undefined, hasPreviousSnapshot: true,
    fetchedAt: NOW.toISOString(), now: NOW,
  });
  assert.equal(noNiche.breakdown.accountFit, 50);
  assert.equal(noNiche.confidence, "medium");
  assert.equal(accountFitScore(undefined, "任意标题"), 50);
  assert.ok(accountFitScore("美食探店", "美食探店避坑清单") > accountFitScore("美食探店", "汽车维修保养"));
});

test("refresh keeps previous data on per-platform failure and prunes old snapshots", async () => {
  const repo = new D1HotTopicsMapper(testDb());
  let round = 0;
  const source = {
    async fetchBoards() {
      round += 1;
      if (round === 1) {
        return [
          { platform: "xiaohongshu", ok: true, board: board("xiaohongshu", "2026-12-11T00:00:00.000Z", [item(1, "旧快照话题")]) },
          { platform: "douyin", ok: true, board: board("douyin", "2026-12-14T01:00:00.000Z", [item(1, "抖音话题甲"), item(2, "抖音话题乙")]) },
        ];
      }
      return [
        { platform: "xiaohongshu", ok: false, error: "upstream timeout" },
        { platform: "douyin", ok: true, board: board("douyin", "2026-12-14T02:00:00.000Z", [item(1, "抖音话题乙"), item(2, "新上榜话题")]) },
      ];
    },
  };
  const service = new HotTopicsService(repo, source, { enabled: true, now: () => NOW });
  await service.refresh(true);
  const summary = await service.refresh(true);
  assert.deepEqual(
    summary.refreshed.map((r) => [r.platform, r.ok]),
    [["xiaohongshu", false], ["douyin", true]],
  );
  const { boards } = await service.boards({});
  const douyin = boards.find((b) => b.platform === "douyin");
  const climbed = douyin.items.find((t) => t.title === "抖音话题乙");
  assert.equal(climbed.previousRank, 2);
  assert.equal(climbed.rankDelta, 1);
  assert.equal(douyin.items.find((t) => t.title === "新上榜话题").lifecycle, "new");
  // 48h 前的小红书旧快照在第二次刷新后被清理（且失败不产生新快照）。
  assert.equal(boards.find((b) => b.platform === "xiaohongshu"), undefined);
});

test("refresh claim enforces 10-minute quota unless forced", async () => {
  assert.equal(HOT_TOPIC_REFRESH_MIN_INTERVAL_MS, 10 * 60 * 1000);
  assert.equal(HOT_TOPIC_STALE_AFTER_MS, 12 * 60 * 1000);
  const repo = new D1HotTopicsMapper(testDb());
  const source = { async fetchBoards() { return []; } };
  let now = NOW;
  const service = new HotTopicsService(repo, source, { enabled: true, now: () => now });
  assert.notEqual(await service.refresh(false), null);
  assert.equal(await service.refresh(false), null);
  now = new Date(NOW.getTime() + 9 * 60 * 1000);
  assert.equal(await service.refresh(false), null);
  now = new Date(NOW.getTime() + 10 * 60 * 1000);
  assert.notEqual(await service.refresh(false), null);
  // force（内部手动刷新）不受名额限制，行为不变。
  assert.notEqual(await service.refresh(true), null);
});

test("query serves from DB within stale window and auto-refreshes after it", async () => {
  const repo = new D1HotTopicsMapper(testDb());
  await repo.saveSnapshot(
    board("douyin", NOW.toISOString(), [item(1, "抖音话题甲")]),
    dedupeItems([item(1, "抖音话题甲")]),
  );
  let fetches = 0;
  let now = NOW;
  const source = {
    async fetchBoards() {
      fetches += 1;
      return [{ platform: "douyin", ok: true, board: board("douyin", now.toISOString(), [item(1, "抖音话题乙")]) }];
    },
  };
  const service = new HotTopicsService(repo, source, { enabled: true, now: () => now });
  // 12 分钟内（含边界）直接查库，不发抓取请求。
  now = new Date(NOW.getTime() + 12 * 60 * 1000);
  const cached = await service.boards({});
  assert.equal(fetches, 0);
  assert.equal(cached.boards[0].items[0].title, "抖音话题甲");
  // 超过 12 分钟自动刷新一次。
  now = new Date(NOW.getTime() + 12 * 60 * 1000 + 1000);
  const refreshed = await service.boards({});
  assert.equal(fetches, 1);
  assert.equal(refreshed.boards[0].items[0].title, "抖音话题乙");
  // 刷新后 10 分钟内再次查询不重复抓取。
  now = new Date(now.getTime() + 9 * 60 * 1000);
  await service.boards({});
  assert.equal(fetches, 1);
});

test("lifecycle compares against ~1h-old baseline, not the previous 10-minute snapshot", async () => {
  const repo = new D1HotTopicsMapper(testDb());
  const at = (minutesAgo) => new Date(NOW.getTime() - minutesAgo * 60 * 1000).toISOString();
  // 抖音：每 10 分钟一份。话题甲 1 小时前第 12、10 分钟前已第 2、最新第 2；
  // 若跟上一轮比是平稳，跟 1 小时前基准比才是爆发。话题乙同理应为衰退。
  const douyinRanks = new Map([
    [70, [2, 9]], [60, [12, 3]], [50, [2, 9]], [40, [2, 9]],
    [30, [2, 9]], [20, [2, 9]], [10, [2, 9]], [0, [2, 9]],
  ]);
  for (const [minutesAgo, [rankA, rankB]] of douyinRanks) {
    const items = [item(rankA, "话题甲"), item(rankB, "话题乙")];
    await repo.saveSnapshot(board("douyin", at(minutesAgo), items), dedupeItems(items));
  }
  // 微博：-70 与 -50 分钟距 1 小时前等距，应取较新的 -50 分钟一份作基准。
  for (const [minutesAgo, rank] of [[70, 12], [50, 6], [10, 2], [0, 2]]) {
    const items = [item(rank, "微博话题")];
    await repo.saveSnapshot(board("weibo", at(minutesAgo), items), dedupeItems(items));
  }
  let fetches = 0;
  const service = new HotTopicsService(repo, {
    async fetchBoards() { fetches += 1; return []; },
  }, { enabled: true, now: () => NOW });
  const { boards } = await service.boards({});
  assert.equal(fetches, 0);
  const douyin = boards.find((b) => b.platform === "douyin");
  const topicA = douyin.items.find((t) => t.title === "话题甲");
  assert.equal(topicA.previousRank, 12);
  assert.equal(topicA.rankDelta, 10);
  assert.equal(topicA.lifecycle, "burst");
  assert.equal(topicA.score.breakdown.momentum, 95);
  const topicB = douyin.items.find((t) => t.title === "话题乙");
  assert.equal(topicB.previousRank, 3);
  assert.equal(topicB.rankDelta, -6);
  assert.equal(topicB.lifecycle, "fading");
  const weibo = boards.find((b) => b.platform === "weibo");
  assert.equal(weibo.items[0].previousRank, 6);
  assert.equal(weibo.items[0].rankDelta, 4);
});

test("baseline falls back to previous snapshot when none is old enough", async () => {
  const repo = new D1HotTopicsMapper(testDb());
  const at = (minutesAgo) => new Date(NOW.getTime() - minutesAgo * 60 * 1000).toISOString();
  // 只有 -20 / -10 / 0 分钟三份，没有 <= 最新-45 分钟的基准，退回上一轮（-10）。
  for (const [minutesAgo, rank] of [[20, 8], [10, 5], [0, 2]]) {
    const items = [item(rank, "抖音话题甲")];
    await repo.saveSnapshot(board("douyin", at(minutesAgo), items), dedupeItems(items));
  }
  // 头条只有最新一份：无对比，生命周期平稳且 rankDelta 为 null。
  const toutiaoItems = [item(1, "头条话题")];
  await repo.saveSnapshot(board("toutiao", at(0), toutiaoItems), dedupeItems(toutiaoItems));

  const service = new HotTopicsService(repo, { async fetchBoards() { return []; } }, {
    enabled: true, now: () => NOW,
  });
  const { boards } = await service.boards({});
  const douyin = boards.find((b) => b.platform === "douyin");
  assert.equal(douyin.items[0].previousRank, 5);
  assert.equal(douyin.items[0].rankDelta, 3);
  assert.equal(douyin.items[0].lifecycle, "rising");
  const toutiao = boards.find((b) => b.platform === "toutiao");
  assert.equal(toutiao.items[0].previousRank, null);
  assert.equal(toutiao.items[0].rankDelta, null);
  assert.equal(toutiao.items[0].lifecycle, "steady");
});

test("saved topics dedup per owner and stay owner-scoped", async () => {
  const repo = new D1HotTopicsMapper(testDb());
  const service = new HotTopicsService(repo, { async fetchBoards() { return []; } }, {
    enabled: true, now: () => NOW,
  });
  const topic = {
    id: "xiaohongshu:ai工具效率清单", platform: "xiaohongshu", platformName: "小红书",
    rank: 1, title: "AI 工具效率清单", url: "https://xhs.example/1", hot: 100,
    hotLabel: "100", tag: "热", verdict: "recommend", verdictLabel: "推荐发",
    angle: "实测", category: "科技", lifecycle: "rising", lifecycleLabel: "上升期",
    rankDelta: 2, previousRank: 3,
    score: { total: 80, breakdown: { heat: 90, momentum: 80, platformFit: 85, differentiation: 70, emotion: 60, accountFit: 85 }, confidence: "medium", confidenceReason: "x" },
    fetchedAt: NOW.toISOString(),
  };
  const first = await service.save(42, topic);
  assert.equal(first.alreadySaved, false);
  assert.ok(first.topic.savedId > 0);
  const again = await service.save(42, { ...topic, title: "AI工具效率清单！" });
  assert.equal(again.alreadySaved, true);
  assert.equal(again.topic.savedId, first.topic.savedId);
  const other = await service.save(7, topic);
  assert.equal(other.alreadySaved, false);

  assert.equal((await service.listSaved(42)).topics.length, 1);
  await assert.rejects(() => service.deleteSaved(7, String(first.topic.savedId)), /不存在/);
  assert.deepEqual(await service.deleteSaved(42, String(first.topic.savedId)), { deleted: true });
  assert.equal((await service.listSaved(42)).topics.length, 0);
  // 也可按话题去重键删除。
  assert.deepEqual(await service.deleteSaved(7, topic.id), { deleted: true });
});

test("controller: disabled 503, user auth, internal query/save/refresh", async () => {
  const repo = new D1HotTopicsMapper(testDb());
  const source = {
    async fetchBoards() {
      return [{ platform: "weibo", ok: true, board: board("weibo", NOW.toISOString(), [item(1, "城市夜跑成新潮流")]) }];
    },
  };
  const disabled = new HotTopicsService(repo, source, { enabled: false, now: () => NOW });
  const disabledRes = await handleHotTopicsRequest(
    new Request("https://content.test/api/hot-topics/boards", { headers: { "x-user-id": "42" } }),
    disabled,
  );
  assert.equal(disabledRes.status, 503);
  assert.equal((await disabledRes.json()).code, 503);

  const service = new HotTopicsService(repo, source, { enabled: true, now: () => NOW });
  const anonymous = await handleHotTopicsRequest(
    new Request("https://content.test/api/hot-topics/boards"), service,
  );
  assert.equal(anonymous.status, 401);

  const refresh = await handleHotTopicsRequest(new Request("https://content.test/internal/hot-topics/refresh", {
    method: "POST", body: "{}",
  }), service);
  assert.equal(refresh.status, 200);
  assert.equal((await refresh.json()).refreshed[0].count, 1);

  const query = await handleHotTopicsRequest(new Request("https://content.test/internal/hot-topics/query", {
    method: "POST", body: JSON.stringify({ userId: 42, niche: "城市生活", limit: 5 }),
  }), service);
  const queryBody = await query.json();
  assert.equal(queryBody.topics.length, 1);
  assert.equal(queryBody.topics[0].platformName, "微博");

  const boardsRes = await handleHotTopicsRequest(
    new Request("https://content.test/api/hot-topics/boards?platform=weibo", { headers: { "x-user-id": "42" } }),
    service,
  );
  const boardsBody = await boardsRes.json();
  assert.equal(boardsBody.code, 200);
  assert.equal(boardsBody.data.boards[0].items[0].title, "城市夜跑成新潮流");

  const badPlatform = await handleHotTopicsRequest(
    new Request("https://content.test/api/hot-topics/boards?platform=unknown", { headers: { "x-user-id": "42" } }),
    service,
  );
  assert.equal(badPlatform.status, 400);
});

test("http source isolates aggregator failure from bilibili/toutiao", async () => {
  const source = new HttpHotTopicsSource({
    aggregatorUrl: "https://aggregator.example/latest.json",
    now: () => NOW,
    fetchFn: async (url) => {
      if (url.includes("aggregator.example")) return new Response("nope", { status: 502 });
      if (url.includes("bilibili")) {
        return Response.json({ data: { list: [{ title: "B站话题", bvid: "BV1", stat: { view: 5 }, tname: "科技" }] } });
      }
      return Response.json({ data: [{ Title: "头条话题", Url: "https://t.example/1", HotValue: 9 }] });
    },
  });
  const results = await source.fetchBoards();
  const byPlatform = Object.fromEntries(results.map((r) => [r.platform, r.ok]));
  assert.deepEqual(byPlatform, {
    xiaohongshu: false, douyin: false, weibo: false, bilibili: true, toutiao: true, hackernews: false,
    bluesky: false, github: false, zhihudaily: false, theverge: false, arstechnica: false, wired: false,
  });
});

test("318: filter before top K, including aliases, named subjects, freshness and neutral empty results", async () => {
  const titles = ["一起秒懂G20", "特朗普补充习近平专机抵达画面", "养老金可持续性该怎么看", "水晶宫2:1击败曼联", "提出倡议推动合作传递信心"];
  const source = { async fetchBoards() {
    return [
      { platform: "douyin", ok: true, board: board("douyin", NOW.toISOString(), titles.map((title, i) => item(i + 1, title))) },
      { platform: "weibo", ok: true, board: board("weibo", NOW.toISOString(), [item(1, "airline"), item(2, "大模型编程"), item(3, "ＡＩ办公"), item(4, "DeepSeek更新"), item(5, "旅游攻略")]) },
      { platform: "toutiao", ok: true, board: board("toutiao", "2026-12-13T15:59:00Z", [item(1, "昨天的AI消息")]) },
    ];
  }};
  const service = new HotTopicsService(new D1HotTopicsMapper(testDb()), source, { enabled: true, now: () => NOW });
  const query = async (args) => {
    const res = await handleHotTopicsRequest(new Request("https://content.test/internal/hot-topics/query", {
      method: "POST", body: JSON.stringify({ userId: 42, ...args }),
    }), service);
    assert.equal(res.status, 200);
    return (await res.json()).topics;
  };
  const raw = await query({ platform: "douyin", niche: "AI 相关话题，面向公众号读者" });
  assert.equal(raw.length, 5);
  assert.ok(raw.every(t => t.score.breakdown.accountFit === 25));
  assert.equal(raw.find(t => t.title === titles[1]).verdict, "caution");
  assert.deepEqual(await query({ platform: "douyin", topic: "AI" }), []);
  assert.deepEqual((await query({ topic: "ai" })).map(t => t.rank).sort(), [2, 3, 4]);
  for (const [topic, title] of [["AI编程", "大模型编程"], ["DeepSeek", "DeepSeek更新"], ["旅游", "旅游攻略"]]) {
    assert.deepEqual((await query({ topic, limit: 1 })).map(t => t.title), [title]);
  }
});

test("hybrid discovery: published peers, real counts and owner-specific reranking, never drafts", async () => {
  const db = testDb(sql => {
    const insert = sql.prepare(`INSERT INTO blog_post(user_id,title,views,status,published_at,category_id,summary,content_inline)
      VALUES (?,?,?,?,'2026-12-05','c','','body')`);
    for (const [title, views] of [["徒步鞋", 800], ["徒步装备", 900], ["电影", 1], ["健康", 3], ["美食", 10]]) insert.run(42,title,views,1);
    insert.run(7,"徒步背包",500,1);
    insert.run(7,"徒步路线",100,1);
    insert.run(7,"徒步草稿",99999,0);
    insert.run(42,"徒步草稿",99999,0);
    insert.run(7,"足球",9999,1);
  });
  const source = { async fetchBoards() { return [{ platform: "weibo", ok: true, board: board("weibo", NOW.toISOString(),
    [item(1,"足球"),item(2,"山野露营"),item(3,"徒步旅行"),item(4,"音乐"),item(5,"绘画")]) }]; } };
  const port = topicResearch(db, { async run(model, {text}) {
    assert.equal(model,"@cf/baai/bge-m3");
    return { data: text.map(t => /徒步|户外|露营/.test(t) ? [2,0] : [0,1]) };
  }});
  const service = new HotTopicsService(new D1HotTopicsMapper(db), source, { enabled:true, now:()=>NOW, research:port });
  const run = async userId => (await handleHotTopicsRequest(new Request("https://content.test/internal/hot-topics/query", {
    method:"POST",body: JSON.stringify({userId, topic:"户外"}),
  }),service)).json();
  const {topics,research} = await run(42);
  assert.equal(research.retrieval,"hybrid");
  assert.deepEqual(topics.map(t=>t.title),["徒步旅行","山野露营"]);
  assert.equal(research.site.samples,2);
  assert.equal(research.site.medianViews,300);
  assert.equal(research.site.articles[0].views,500);
  assert.equal(research.ownSamples,5);
  assert.equal(research.ranking[0].history.samples,2);
  assert.ok(research.ranking[0].history.adjustment > 0);
  const other = await run(7);
  assert.equal(other.research.ownSamples,3);
  assert.deepEqual(other.topics.map(t=>t.title),["山野露营","徒步旅行"]);
  assert.ok(other.research.ranking.every(r=>!r.history));
  assert.equal(other.research.feed,"unconfigured");
  port.embed = async () => [[0,0]];
  const fallback = await service.queryFlat({topic:"徒步"},42);
  assert.equal(fallback.research.embedding,"unavailable");
  assert.deepEqual(fallback.topics.map(t=>t.title),["徒步旅行"]);
});

test("licensed samples: exact counters, deduplicated comment needs, thresholds, freshness and failure isolation", async t => {
  const sample = { title:"园艺浇水",platform:"示例",url:"https://example.com/p",observedAt:NOW.toISOString(),publishedAt:"2026-12-10",followers:500,likes:100,reads:872,
    comments:["怎么用？","怎么用？","多少钱", "私密原文不回传"] };
  const feed = t.mock.method(globalThis,"fetch", async () => Response.json({items:[sample, sample,
    {...sample,url:"https://example.com/q",followers:0,reads:"1万+",likes:800},
    {...sample,url:"https://example.com/r",followers:10001,likes:9999},
    {...sample,url:"https://example.com/s",observedAt:"2026-12-05",publishedAt:"2026-12-01"},
    {...sample,url:"https://example.com/t",title:"体育"},
  ]}));
  const db = testDb(()=>{});
  const port = topicResearch(db, undefined,"https://example.com/feed");
  const service = new HotTopicsService(new D1HotTopicsMapper(db),{async fetchBoards(){return [];}},{enabled:true,now:()=>NOW,research:port});
  const {research,topics} = await service.queryFlat({topic:"园艺"},42);
  assert.deepEqual(topics,[]);
  assert.equal(research.external.length,3);
  assert.deepEqual(research.peerReads, [{platform:"示例",samples:2,medianReads:872}]);
  assert.deepEqual((await service.queryFlat({topic:"园艺",platform:"weibo"},42)).research.external,[]);
  const [first] = research.external;
  assert.equal(first.reads,872);
  assert.equal(first.breakout,true);
  assert.equal(first.commentSample,3);
  assert.deepEqual(first.demands.map(d=>d.count),[1,1]);
  assert.ok(!JSON.stringify(research).includes("私密原文"));
  assert.ok(research.external.slice(1).every(x=>!x.breakout));
  assert.equal(research.external.find(x=>x.followers===0).reads,undefined);
  feed.mock.mockImplementation(async()=>new Response(null,{status:503}));
  assert.equal((await service.queryFlat({topic:"园艺"},42)).research.feed,"unavailable");
});

test("external cross-board signal beats single rank, preserves region and ignores stale boards", async () => {
  const source = new HttpHotTopicsSource({ now:()=>NOW, youtubeKey:"fixture", xBearer:"fixture", youtubeRegion:"SG",
    fetchFn: async (input, init) => {
      const url = new URL(input);
      if (url.hostname === "api.x.com") {
        assert.equal(init.headers.authorization,"Bearer fixture");
        return Response.json({data:[{trend_name:"#AI 发布会",tweet_count:120}]});
      }
      if (url.hostname === "www.googleapis.com") {
        assert.equal(init.headers["x-goog-api-key"],"fixture");
        assert.equal(url.searchParams.get("regionCode"),"SG");
        return Response.json({items:[{id:"dQw4w9WgXcQ",snippet:{title:"AI发布会"},statistics:{viewCount:"3400"}}]});
      }
      assert.equal(init.headers.authorization,undefined);
      assert.equal(init.headers["x-goog-api-key"],undefined);
      return Response.json({boards:[{platform:"weibo",fetched_at:NOW.toISOString(),items:[item(1,"其他大事"),item(2,"AI发布会！")]},
        {platform:"douyin",fetched_at:"2026-12-13T03:00:00Z",items:[item(1,"AI发布会")]}]});
    }});
  const db = testDb(()=>{});
  const service = new HotTopicsService(new D1HotTopicsMapper(db),source,{enabled:true,now:()=>NOW,research:topicResearch(db)});
  const {topics,research} = await service.queryFlat({limit:1},42);
  assert.equal(topics.length,1);
  assert.equal(research.crossPlatform[0].id,topics[0].id);
  assert.deepEqual(research.crossPlatform[0].sources.map(s=>s.platform).sort(),["weibo","x","youtube"]);
  assert.equal(research.coverage.find(p=>p.platform==="douyin").status,"outdated");
  assert.equal(research.coverage.find(p=>p.platform==="xiaohongshu").status,"missing");
  assert.equal(research.coverage.find(p=>p.platform==="youtube").board,"YouTube mostPopular SG");
  const single = await service.queryFlat({platform:"x"},42);
  assert.equal(single.topics[0].hotLabel,"120 帖子");
  assert.deepEqual(single.research.crossPlatform,[]);
});

test("Hacker News partial feed preserves original position and discussion URL", async () => {
  const source = new HttpHotTopicsSource({now:()=>NOW, fetchFn:async url=> {
    if (url.endsWith("topstories.json")) return Response.json([21,22,23]);
    if (url.endsWith("/22.json")) return Response.json({type:"story", id:22, title:"AI inference", score:53});
    if (url.endsWith("/23.json")) return Response.json({type:"story", id:23, title:"Unlisted",dead:true});
    return new Response(null,{status:503});
  }});
  const hn = (await source.fetchBoards()).find(r=>r.platform==="hackernews");
  assert.equal(hn.board.items.length,1);
  assert.equal(hn.board.items[0].rank,2);
  assert.equal(hn.board.items[0].hotLabel,"53 points");
  assert.equal(hn.board.items[0].url,"https://news.ycombinator.com/item?id=22");
});

import { parseDiscovery, blueskySamples } from "../.test-build/mappers/topic-discovery-mapper.js";
import { clusterEvents } from "../.test-build/services/topic-clusters.js";

test("discovery: GitHub daily stars, RSS/Atom timestamps and publisher link validation", () => {
  const [repo] = parseDiscovery("github", `<article><h2><a href="/org/repo">org/repo</a></h2><p>AI &amp; NLP</p>1,200 stars today</article>`,NOW);
  assert.equal(repo.hot,1200);
  assert.equal(repo.category,"AI & NLP");
  assert.equal(repo.url,"https://github.com/org/repo");
  const entry = `<entry><title><![CDATA[New &amp; old]]></title><link rel="alternate" href="https://www.theverge.com/test"/><published>2026-12-13T10:00:00Z</published></entry>`;
  const articles = parseDiscovery("theverge",entry+entry.replace("2026-12-13","2025-12-13")+entry.replace("www.theverge.com","example.org"),NOW);
  assert.equal(articles.length,1);
  assert.equal(articles[0].title,"New & old");
  assert.equal(parseDiscovery("wired",`<item><title>Test</title><link>https://www.wired.com/a</link><pubDate>Sun, 13 Dec 2026 12:04:00 +0000</pubDate></item>`,NOW)[0].evidence.publishedAt,"2026-12-13T12:04:00.000Z");
  const zh = {platform:"zhihu",items:[item(1,"科技")],fetched_at:NOW.toISOString()};
  assert.ok(parseAggregatorBoards({boards:[zh]},NOW).find(x=>x.platform==="zhihu").ok);
  assert.ok(!parseAggregatorBoards({boards:[{...zh,fetched_at:null}]},NOW).some(x=>x.platform==="zhihu" && x.ok));
});

test("cross-language clustering checks event, version, entity, negation and platform", () => {
  const row=(platform,title)=>({t:{platform,title}});
  const zh=row("weibo","OpenAI 发布 GPT-5.2");
  const en=row("x","OpenAI launches GPT-5.2");
  const groups=clusterEvents([zh,en,row("github","OpenAI launches GPT-5.3"),row("youtube","OpenAI shuts down GPT-5.2"),row("douyin","OpenAI denies GPT-5.2 release")]);
  assert.equal(groups.length,4);
  assert.equal(groups[0].kind,"bilingual");
  assert.equal(groups[0].rows.length,2);
  const pair=[row("weibo","英伟达发布新产品"),row("x","Nvidia launches new hardware")];
  assert.equal(clusterEvents(pair).length,2);
  assert.equal(clusterEvents(pair,new Map(pair.map(r=>[r.t.title,[1,0]])))[0].kind,"vector");
  assert.equal(clusterEvents([zh,zh])[0].rows.length,1);
});

test("D1: authentic metric pairings survive refresh, missing followers are unknown, editorial and discovery never count as ranked", async () => {
  const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const sample = await blueskySamples(async url=>url.includes("getProfiles") ? {profiles:[{did,followersCount:300}]} : {feed:[{post:{
    author:{did},likeCount:180,uri:`at://${did}/app.bsky.feed.post/example`,record:{text:"AI launch",createdAt:NOW.toISOString()}
  }}]}, NOW);
  assert.equal(sample.ok,true);
  const source = new HttpHotTopicsSource({now:()=>NOW,fetchFn:async url=>{
    if (url.includes("/popular?")) return Response.json({data:{list:[1,2].map(mid=>({title:`AI测试${mid}`,pubdate:NOW.getTime()/1000-500,
      owner:{mid},bvid:`BV${mid}`,stat:{like:200,view:50000}}))}});
    if (url.includes("relation/stat")) return Response.json({code:0,data:{mid:1,follower:500}});
    if (url.includes("daily.zhihu.com")) return new Response('<a href="/story/123"><span class="title">AI 日报</span></a>');
    return new Response(null,{status:503});
  }});
  const boards=(await source.fetchBoards()).filter(r=>r.ok);
  const db=testDb(()=>{});
  const service=new HotTopicsService(new D1HotTopicsMapper(db),{async fetchBoards(){return [...boards,sample];}},{enabled:true,now:()=>NOW,research:topicResearch(db)});
  const {topics,research}=await service.queryFlat({topic:"AI"},42);
  assert.deepEqual(topics.map(t=>t.platform),["bilibili","bilibili"]);
  assert.equal(research.measuredVideos,1);
  assert.equal(research.measuredPosts,1);
  assert.equal(research.breakoutMatches,2);
  assert.equal(research.external.find(p=>p.platform==="bilibili").likes,200);
  assert.equal(research.external.find(p=>p.platform==="bluesky").authorUrl,`https://bsky.app/profile/${did}`);
  assert.equal(research.news[0].source,"知乎日报");
  assert.equal(research.coverage.find(c=>c.platform==="zhihu").status,"missing");
  assert.equal((await service.queryFlat({platform:"zhihu"},42)).topics.length,0);
  assert.deepEqual((await service.boards({})).boards.map(b=>b.platform),["bilibili"]);
});

test('mixed snapshots preserve evidence, newer baseline ties, deduplication and logical expiry', async () => {
  const db = testDb();
  const repo = new D1HotTopicsMapper(db);
  for (const [id, stamp] of [[1,'01:55'],[2,'02:05']]) {
    await db.prepare(`INSERT INTO hot_topic_snapshot(id,platform,board_name,fetched_at,item_count,created_at)
      VALUES(?,'weibo','weibo榜',?,1,'now')`).bind(id, `2026-12-14T${stamp}:00.000Z`).run();
    await db.prepare(`INSERT INTO hot_topic_item(snapshot_id,platform,rank,title,normalized_title,evidence_json)
      VALUES(?,'weibo',1,'legacy','legacy','{"likes":17}')`).bind(id).run();
  }
  const items = dedupeItems([item(1,'current',{evidence:{likes:25}})]);
  const latest = board('weibo', NOW.toISOString(), items);
  const id = await repo.saveSnapshot(latest, items);
  assert.equal(await repo.saveSnapshot(latest, []), id);
  const pair = (await repo.latestAndBaselineSnapshots()).get('weibo');
  assert.equal(pair[0].items[0].evidence.likes, 25);
  assert.equal(pair[1].id, 2);
  assert.equal(pair[1].items[0].evidence.likes, 17);
  await repo.pruneSnapshots('2026-12-15T00:00:00.000Z');
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM hot_topic_snapshot').first()).n, 1);
  assert.equal(await repo.latestSnapshotFetchedAt(), null);
  assert.equal((await repo.latestAndBaselineSnapshots()).size, 0);
});
