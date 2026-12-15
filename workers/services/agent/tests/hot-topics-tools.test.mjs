import assert from "node:assert/strict";
import test from "node:test";
import { ContentAgentToolsMapper } from "../.test-build/mappers/content-agent-tools-mapper.js";
import { AgentContentToolsService } from "../.test-build/services/agent-content-tools-service.js";
import { CONTENT_MUTATION_TOOLS, CONTENT_QUERY_TOOLS } from "../.test-build/services/agent-tool-definitions.js";
import { BUILTIN_AGENT_SKILLS } from "../.test-build/services/builtin-agent-skills.js";

const TOPIC = {
  id: "xiaohongshu:ai工具效率清单",
  platform: "xiaohongshu",
  platformName: "小红书",
  rank: 1,
  title: "AI 工具效率清单",
  url: "https://xhs.example/1",
  hot: 9_475_000,
  hotLabel: "947.5万",
  tag: "热",
  verdict: "recommend",
  verdictLabel: "推荐发",
  angle: "做一次真实实测",
  category: "科技",
  lifecycle: "rising",
  lifecycleLabel: "上升期",
  rankDelta: 3,
  previousRank: 4,
  score: {
    total: 82,
    breakdown: { heat: 90, momentum: 70, platformFit: 85, differentiation: 75, emotion: 65, accountFit: 85 },
    confidence: "medium",
    confidenceReason: "基于榜单排名与历史快照，未含账号历史表现数据",
  },
  fetchedAt: "2026-12-14T02:00:00.000Z",
};

function mapperWith(respond) {
  const calls = [];
  const mapper = new ContentAgentToolsMapper({
    CONTENT_AUTOMATION_SERVICE_URL: "https://content.example/base",
    CONTENT_AUTOMATION_SERVICE_TOKEN: "internal-secret",
    CONTENT_AUTOMATION_SERVICE: {
      async fetch(request) {
        calls.push(request);
        return respond(new URL(request.url), request);
      },
    },
  });
  return { mapper, calls };
}

test("query_hot_topics calls internal endpoint with niche and returns contract shape", async () => {
  const { mapper, calls } = mapperWith(async (url, request) => {
    assert.equal(url.pathname, "/internal/hot-topics/query");
    const body = await request.clone().json();
    assert.deepEqual(body, { userId: 42, niche: "AI 工具", limit: 5 });
    return Response.json({ topics: [TOPIC], generatedAt: "2026-12-14T03:00:00.000Z" });
  });
  const service = new AgentContentToolsService(mapper);
  const result = await service.execute(42, "query_hot_topics", { niche: "AI 工具", limit: 5 });
  assert.equal(result.data.ok, true);
  assert.equal(result.data.topics[0].title, "AI 工具效率清单");
  assert.equal(result.data.note, "评分仅为排序参考，不是爆款概率");
  assert.match(result.answer, /不是爆款概率/);
  assert.match(result.answer, /指定生成/);
  assert.equal(calls[0].headers.get("x-dinqor-service-token"), "internal-secret");
  assert.equal(calls[0].headers.get("x-user-id"), "42");
});

test("save_hot_topic forwards the exact topic object and reports dedup", async () => {
  const { mapper } = mapperWith(async (url, request) => {
    assert.equal(url.pathname, "/internal/hot-topics/save");
    const body = await request.clone().json();
    assert.equal(body.userId, 42);
    assert.deepEqual(body.topic, TOPIC);
    return Response.json({ saved: true, alreadySaved: true, topic: { ...TOPIC, savedId: 9 } });
  });
  const service = new AgentContentToolsService(mapper);
  const result = await service.execute(42, "save_hot_topic", { topic: TOPIC });
  assert.equal(result.data.ok, true);
  assert.equal(result.data.saved, true);
  assert.equal(result.data.alreadySaved, true);
  assert.equal(result.data.topic.savedId, 9);
});

test("hot topics tools surface disabled feature as a normalized error", async () => {
  const { mapper } = mapperWith(async () =>
    Response.json({ code: 503, message: "今日爆款选题功能未启用", data: null }, { status: 503 }));
  const service = new AgentContentToolsService(mapper);
  await assert.rejects(
    () => service.execute(42, "query_hot_topics", {}),
    (error) => error.status === 503 && /未启用/.test(error.message),
  );
});

test("save_hot_topic validates topic shape before calling content service", async () => {
  const { mapper, calls } = mapperWith(async () => Response.json({}));
  const service = new AgentContentToolsService(mapper);
  await assert.rejects(() => service.execute(42, "save_hot_topic", { topic: { title: "x" } }), /topic/);
  assert.equal(calls.length, 0);
});

test("tool definitions and builtin skill are registered", () => {
  const query = CONTENT_QUERY_TOOLS.find((tool) => tool.name === "query_hot_topics");
  assert.ok(query);
  assert.deepEqual(query.parameters.properties.platform.enum,
    ["xiaohongshu", "douyin", "weibo", "bilibili", "toutiao", "x", "youtube", "hackernews", "github", "zhihu"]);
  assert.deepEqual(query.parameters.properties.verdict.enum, ["recommend", "format", "caution"]);
  assert.match(query.description, /不是爆款概率/);
  assert.ok(CONTENT_MUTATION_TOOLS.some((tool) => tool.name === "save_hot_topic"));

  const skill = BUILTIN_AGENT_SKILLS.find((entry) => entry.skillKey === "daily-viral-topics");
  assert.ok(skill);
  assert.ok(skill.toolNames.includes("query_hot_topics"));
  assert.ok(skill.toolNames.includes("save_hot_topic"));
  assert.match(skill.instructions, /不是爆款概率/);
  assert.match(skill.instructions, /绝不自动发布/);
});

test("318: pass a hard subject, keep audience separate and distinguish an empty board from disabled service", async () => {
  const { mapper } = mapperWith(async (_, request) => {
    assert.equal((await request.json()).topic, "AI");
    return Response.json({ topics: [], generatedAt: TOPIC.fetchedAt, research: { site: { samples: 2 }, feed: "unconfigured" } });
  });
  for (const args of [{ topic: "AI", niche: "职场" }, { niche: "AI 相关话题，面向公众号读者", limit: 5 }]) {
    const result = await new AgentContentToolsService(mapper).execute(42, "query_hot_topics", args);
    assert.equal(result.data.hasBoardMatch, false);
    assert.equal(result.data.research.site.samples, 2);
    assert.match(result.data.hint, /search_web/);
    assert.doesNotMatch(result.answer, /未启用/);
  }
});

test("topic research skill exposes evidence tools and separates all three evidence levels", () => {
  const skill = BUILTIN_AGENT_SKILLS.find(s => s.skillKey === "daily-viral-topics");
  assert.equal(CONTENT_QUERY_TOOLS.find(t => t.name === "query_hot_topics").parameters.properties.topic.type, "string");
  for (const name of ["search_web", "read_webpage"]) assert.ok(skill.toolNames.includes(name));
  for (const label of ["今日热榜", "近期趋势", "原创策划", "只输出一个"]) assert.ok(skill.instructions.includes(label));
});
