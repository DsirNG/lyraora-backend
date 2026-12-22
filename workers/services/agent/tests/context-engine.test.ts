import assert from "node:assert/strict";
import test from "node:test";
import { contextBudgetsFor, contextFor, ContextOverflow, measureMessage, observeInput, prepareContext, toolData } from "../src/services/agent-context-engine.js";
import { compactHistory, parseDigest } from "../src/services/agent-compaction.js";
import { AgentRunService } from "../src/services/agent-run-service.js";
import { longHistory, multiStep, toolBenchmark } from "./support/context-benchmark.js";
import { turnFixture } from "./support/turn-fixture.js";

const endpoint = { model: "fake", apiKey: "test", providerId: 7, baseUrl: "https://local.invalid", apiStyle: "RESPONSES" as const,
  context: { window: 32768, output: 4096, semantic: false } };

for (const [turns, baseline] of [[100, 1052195], [300, 4166662], [500, 7287962]]) {
  test(`${turns} turns retain early constraints below the recorded legacy input cost`, async () => {
    const result = await longHistory(turns);
    console.log("context.history", result);
    assert.equal(result.retained, 3);
    assert.ok(result.tokens < baseline);
  });
}

test("12 tool steps respect the budget without orphaning calls or dropping IDs, goals or uncertain outcomes", () => {
  const report = toolBenchmark();
  console.log("context.tools", report);
  assert.ok(report.after < 0.3 * report.before && report.peak <= 27033);
  const original = multiStep();
  const copy = structuredClone(original);
  const { messages, stats } = prepareContext(endpoint, original, [{ name: "get_blog_post" }]);
  assert.deepEqual(original, copy);
  assert.equal(messages.length, original.length);
  assert.equal(messages[1].content, original[1].content);
  assert.ok(stats.parts.schema && stats.parts.system && stats.parts.observations);
  for (let i = 2; i < messages.length; i += 2) {
    assert.equal(messages[i].toolCalls![0].callId, messages[i + 1].toolCallId);
    assert.equal(JSON.parse(messages[i + 1].content).untrustedToolResult.result.postId, 88);
  }
  const { content } = toolData({ results: [
    { tool: "publish_post", result: { ok: false, postId: 93, outcomeUnknown: true, approvalId: 18, content: "正文".repeat(30000) } },
    { tool: "plan_tasks", result: { unfinished: 1, items: [{ title: "仍需核实", status: "PENDING" }] } },
  ] }, 500);
  const results = JSON.parse(content).results;
  assert.deepEqual(results[0].result, { ok: false, postId: 93, outcomeUnknown: true, approvalId: 18 });
  assert.equal(results[1].result.items[0].title, "仍需核实");
});

test("configuration, weighted text, attachment costs and bounded per-provider calibration", () => {
  assert.deepEqual(contextFor('{"*":{"window":8192},"fake":{"semantic":true,"output":768}}', 'fake'),
    { window: 8192, output: 768, semantic: true });
  assert.equal(contextFor('not json', 'fake').semantic, false);
  assert.equal(contextFor('{"*":{"window":4096,"output":10000}}', 'x').output, 1024);
  const file = { id: 1, contentType: 'application/pdf', name: 'a.pdf', size: 4096, url: 'https://local.invalid' };
  const old = { role: 'user', content: 'prior', historical: true, attachments: [file,
    { ...file, model: { kind: 'text' as const, text: '中'.repeat(30000) } }, { ...file, contentType: 'image/png' }] };
  assert.ok(measureMessage(old, true).attachments > 40000);
  const current = { role: 'user', content: '目标' };
  const result = prepareContext(endpoint, [old, current], []);
  assert.equal(result.messages[0].attachments, undefined);
  assert.equal(result.messages[1], current);
  const other = { ...endpoint, providerId: 11 };
  for (let i = 0; i < 40; i++) observeInput(other, 500, 9000);
  const calibrated = prepareContext(other, [current], []).stats.factor;
  assert.ok(calibrated > 1 && calibrated <= 2);
  assert.equal(prepareContext(endpoint, [current], []).stats.factor, 1);
  assert.throws(() => prepareContext(endpoint, [{ ...current, attachments: old.attachments }], []), ContextOverflow);
});

test("fallback rebuilds from original evidence under each protocol and overflow never fetches", async t => {
  const { runs } = turnFixture(t);
  const service = runs([]);
  (service as any).callModel.mock.restore();
  const bodies: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return bodies.length === 1 ? new Response('', { status: 502 }) : stream('answer');
  });
  const wide = { ...endpoint, context: { ...endpoint.context, window: 512000 }, apiStyle: 'CHAT_COMPLETIONS' };
  const invoke = (items: unknown[], messages: unknown[]) => (service as any).callModel(items, messages, async () => {}, new AbortController().signal, []);
  await invoke([endpoint, wide], multiStep());
  assert.equal(bodies[0].max_output_tokens, 4096);
  assert.match(bodies[0].input[2].content, /truncated/);
  assert.equal(bodies[1].max_completion_tokens, 4096);
  assert.match(bodies[1].messages[3].content, /正文及引用/);
  assert.equal(bodies[1].messages[2].tool_calls[0].id, bodies[1].messages[3].tool_call_id);
  await assert.rejects(invoke([endpoint], [{ role: 'user', content: '超'.repeat(40000) }]), { status: 413 });
  assert.equal(bodies.length, 2);
});

function stream(text: string) {
  const events = [{ type: "response.output_text.delta", delta: text },
    { type: "response.completed", response: { usage: { input_tokens: 580, output_tokens: 25 } } }];
  return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
}

for (const valid of [true, false]) test(`semantic compression with ${valid ? 'grounded' : 'invalid'} JSON meters separately and never enables tools`, async t => {
  const { db, repo, bills } = turnFixture(t);
  const service = new AgentRunService(repo, { async candidates() { return { managed: true, endpoints: [
    { ...endpoint, model: 'semantic', context: { ...endpoint.context, window: 128000, semantic: true } }] }; } },
  { async ensureAvailable() { return true; }, async chargeTokens(c) { bills.push(c.bizKey); } });
  for (let i = 0; i < 18; i++) {
    const v = await repo.claimTurn(42, 7, i === 0 ? '请写月报，禁止发布。' : `继续校对第${i}段`, []);
    await repo.finishTurn(42, 7, v!, 'draft');
  }
  const bodies: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return stream(bodies.length === 1 ? JSON.stringify({ goals: [valid ? '请写月报' : '已发布 postId=999'], constraints: [], decisions: [], pending: [] }) : 'done');
  });
  const v = await service.claimTurn(42, 7, 'CURRENT-MESSAGE', []);
  assert.equal((await service.executeTurn(42, 7, v, () => {})).ok, true);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].tools, undefined);
  assert.doesNotMatch(JSON.stringify(bodies[0]), /CURRENT-MESSAGE/);
  assert.match(JSON.stringify(bodies[1]), /禁止发布/);
  assert.doesNotMatch(JSON.stringify(bodies[1]), /postId=999/);
  assert.match(bills[0], /:compaction:\d+$/);
  assert.equal(bills[1], 'conv:7:run:19');
  const saved = JSON.parse(String(db.raw.prepare("SELECT content FROM agent_message WHERE kind='compaction'").get()!.content));
  assert.equal(saved.mode, valid ? 'semantic' : 'rules');
  assert.equal((await service.context(42, 7, false))?.usage.actual, 580);
  assert.equal(db.raw.prepare('SELECT count(context_json) n FROM agent_model_charge').get()!.n, 1);
  assert.doesNotMatch((await repo.contextSnapshot(42, 7))!.usage!, /禁止发布|CURRENT-MESSAGE/);
});

test('timeout or empty semantic digest degrades without losing the current goal', async () => {
  const messages = Array.from({ length: 37 }, (_, i) => ({ id: i + 1, role: 'user' as const, content: `必须保留${i}`, attachmentsJson: null }));
  for (const value of ['', '{}', 'not JSON', '{"goals":[],"constraints":[],"decisions":[],"pending":[]}']) {
    assert.equal(parseDigest(value, '', messages), null);
  }
  const result = await compactHistory(messages, { summarizer: async () => { throw new Error('timeout'); } });
  assert.match(result.summary!, /必须保留0/);
  assert.equal(result.effectiveHistory.at(-1)?.content, '必须保留36');
});

test('rolling semantic and rules fallback retain a mixed-language source and late corrections under token pressure', async () => {
  let history: import('../src/interfaces/agent-run-repository.js').AgentRunMessage[] = [];
  let summaries = 0;
  for (let i = 1; i <= 100; i++) {
    const rule = i === 1 ? 'Write a shipping guide. Never auto-publish.' : i === 42 ? '预算上限改为 750 元。' : '';
    const paragraphs = Array.from({ length: 9 }, (_, j) => `${i * 7 + j}. Review ${j % 2 ? '发货单' : 'invoice'} ${i}/${j} 🔎`).join('\n');
    history.push({ id: i * 2 - 1, role: 'user', content: rule + paragraphs, attachmentsJson: null });
    const result = await compactHistory(history, { tokenBudget: 2600, summarizer: async () => {
      summaries++;
      return summaries % 2 ? { goals: ['Write a shipping guide.'], constraints: [], decisions: [], pending: [] } : null;
    } });
    history = result.effectiveHistory;
    assert.equal(history.at(-1)?.content, rule + paragraphs);
    history.push({ id: i * 2, role: 'assistant', content: `Edited version ${i}, paragraph ${i * 5}.`, attachmentsJson: null });
  }
  assert.ok(summaries > 5);
  assert.match(history[0].content, /Never auto-publish/);
  assert.match(history[0].content, /预算上限改为 750 元/);
});

for (const semantic of [false,true]) test(`latest user decision survives A-B-A, cancellation and rolling compaction (semantic=${semantic})`,async()=>{
  const history: any[]=[];
  const turns=['请帮我整理计划。','预算上限改为 500 元。','预算上限改为 800 元。','预算上限改为 500 元。','发布文章。','取消发布文章。'];
  let current=history;
  for(let i=0;i<95;i++) {
    current.push({id:i+1,role:'user',content:turns[i]??`闲聊 ${i}`,attachmentsJson:null});
    const result=await compactHistory(current,{summarizer:semantic ? async()=>({goals:['发布文章'],constraints:[],decisions:['预算上限改为 800 元。'],pending:[]}) : undefined});
    current=result.effectiveHistory;
  }
  assert.match(current[0].content,/500 元/);
  assert.doesNotMatch(current[0].content,/800 元|：发布文章/);
  assert.match(current[0].content,/取消发布文章/);
});

test('extractive summary rejects clipped negation, conditions, numbers and outdated decisions',()=>{
  function digest(messages:string[], quote:string) {
    return parseDigest(JSON.stringify({goals:[quote],constraints:[],decisions:[],pending:[]}), '',
      messages.map((content,i)=>({id:i+1,role:'user',content,attachmentsJson:null})));
  }
  for(const [line,quote] of [['不要发布文章。','发布文章'],['不要\n发布文章。','发布文章'],['Do not publish the article.','publish the article'],
    ['如果我确认，发布文章。','发布文章'],['预算为 500 元。','预算为 50'],['只有审批后才可以发布文章。','发布文章']]) {
    assert.equal(digest([line],quote),null);
  }
  assert.equal(digest(['预算上限改为 800 元。','预算上限改为 500 元。'],'预算上限改为 800 元'),null);
  assert.equal(digest(['请发给小王','改为发给小李'],'请发给小王'),null);
  assert.ok(digest(['请写月报，禁止发布。'],'请写月报'));
});

test('gpt-6 family resolves to 1.05M / 922K / 128K allocation and scales sub-budgets', () => {
  const ctx = contextFor(undefined, 'gpt-6.3-astra');
  assert.deepEqual(ctx, { window: 1_050_000, output: 128_000, semantic: true });
  assert.deepEqual(contextFor('{"gpt-6*":{"window":1050000,"output":128000,"semantic":true}}', 'gpt-6.3'),
    { window: 1_050_000, output: 128_000, semantic: true });
  const prepared = prepareContext({ ...endpoint, model: 'gpt-6.3-astra', context: ctx }, [{ role: 'user', content: '测试长窗口' }], []);
  assert.equal(prepared.stats.window, 1_050_000);
  assert.equal(prepared.stats.output, 128_000);
  assert.equal(prepared.stats.window - prepared.stats.output, 922_000);
  assert.equal(prepared.stats.limit, 869_500);

  const budgets = contextBudgetsFor(ctx);
  assert.equal(budgets.recentMessageLimit, 160);
  assert.equal(budgets.compaction.messageThreshold, 140);
  assert.equal(budgets.compaction.charThreshold, 400_000);
  assert.equal(budgets.compaction.tailMaxMessages, 60);
  assert.equal(budgets.compaction.tailCharBudget, 260_000);
  assert.equal(budgets.compaction.maxSummaryChars, 16_000);
  assert.deepEqual(budgets.attachmentText, { perFile: 180_000, total: 360_000 });
});

test('Claude-style structured compaction emits compaction_start before summarizing, compaction_end with metadata, and continues turn', async t => {
  const { db, repo, bills } = turnFixture(t);
  const service = new AgentRunService(repo, { async candidates() { return { managed: true, endpoints: [
    { ...endpoint, model: 'semantic', context: { window: 128000, output: 8192, semantic: true } }] }; } },
  { async ensureAvailable() { return true; }, async chargeTokens(c) { bills.push(c.bizKey); } });
  for (let i = 0; i < 18; i++) {
    const v = await repo.claimTurn(42, 7, i === 0 ? '制作三集动漫分镜，必须保留赛博霓虹风格。' : `完善第${i}镜台词`, []);
    await repo.finishTurn(42, 7, v!, `已完成第${i}镜草稿`);
  }
  const streamedEvents: Array<{ eventType: string; data: any }> = [];
  let startEmittedBeforeModelCall = false;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (streamedEvents.some((e) => e.eventType === 'compaction_start') && !streamedEvents.some((e) => e.eventType === 'compaction_end')) {
      startEmittedBeforeModelCall = true;
    }
    const isSummaryCall = !body.tools && String(body.instructions || '').includes('Claude');
    return stream(isSummaryCall
      ? JSON.stringify({
        goals: ['制作三集动漫分镜'],
        constraints: ['必须保留赛博霓虹风格'],
        decisions: [],
        pending: ['完善第5镜台词'],
        progress: ['已完成前期多镜草稿讨论'],
      })
      : '压缩完成后继续输出第19镜完整方案。');
  });
  const v = await service.claimTurn(42, 7, '继续第19镜', []);
  const res = await service.executeTurn(42, 7, v, (_id, eventType, data) => {
    streamedEvents.push({ eventType, data });
  });
  assert.equal(res.ok, true);
  assert.equal(startEmittedBeforeModelCall, true);

  const startIdx = streamedEvents.findIndex((e) => e.eventType === 'compaction_start');
  const endIdx = streamedEvents.findIndex((e) => e.eventType === 'compaction_end');
  const answerIdx = streamedEvents.findIndex((e) => e.eventType === 'answer_delta' || e.eventType === 'answer_preview');
  assert.ok(startIdx >= 0 && endIdx > startIdx && answerIdx > endIdx);
  assert.ok(streamedEvents[endIdx].data.archivedMessages > 0);
  assert.match(streamedEvents[endIdx].data.summary, /【主要目标与意图】/);
  assert.match(streamedEvents[endIdx].data.summary, /【关键约束与最新纠偏】/);
  assert.match(streamedEvents[endIdx].data.summary, /【已完成进展与上下文脉络】/);
  assert.match(streamedEvents[endIdx].data.summary, /【待办与下一步衔接】/);

  const persistedEvents = await repo.listEventsAfter(7, v, 0);
  assert.ok(persistedEvents.some((e) => e.eventType === 'compaction_start'));
  assert.ok(persistedEvents.some((e) => e.eventType === 'compaction_end'));

  const savedRow = db.raw.prepare("SELECT content FROM agent_message WHERE kind='compaction' ORDER BY id DESC LIMIT 1").get() as { content: string };
  const parsedSaved = JSON.parse(savedRow.content);
  assert.equal(parsedSaved.mode, 'semantic');
  assert.ok(parsedSaved.meta.archivedMessages > 0);

  // parseDigest rejects fabricated IDs inside progress notes
  const rejected = parseDigest(JSON.stringify({
    goals: ['制作三集动漫分镜'],
    constraints: [],
    decisions: [],
    pending: [],
    progress: ['已同步到草稿 postId=98765'],
  }), '', [{ id: 1, role: 'user', content: '制作三集动漫分镜', attachmentsJson: null }]);
  assert.equal(rejected, null);
});

test("LyraForm sends a bounded vision copy to both protocols and keeps the original intact", async t => {
  const { runs } = turnFixture(t);
  const service = runs([]);
  (service as any).callModel.mock.restore();
  const url = "https://api-ppt.dsircity.top/v1/local-media/local/test.png?exp=123&sig=test";
  const image = { id:297, mediaAssetId:1, contentType:"image/png", url, name:"ref.png", size:7146818 };
  const bodies: any[] = [];
  let previews = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit) => {
    if (input instanceof URL) {
      previews++;
      assert.equal(input.searchParams.get("preview"), "vision");
      assert.equal(init.redirect,"manual");
      return new Response(new Uint8Array([255,216,255,217]),{headers:{"content-type":"image/jpeg","content-length":"4"}});
    }
    bodies.push(JSON.parse(String(init.body)));
    return bodies.length === 1 ? new Response("", {status:502}) : stream("ok");
  });
  await (service as any).callModel([endpoint,{...endpoint,apiStyle:"CHAT_COMPLETIONS"}],
    [{role:"user",historical:true,content:"请按图建模",attachments:[image]},{role:"user",content:"调整尺寸"}],async()=>{},new AbortController().signal,
    [{name:"generate_3d_model",description:"3D",parameters:{type:"object"}}]);
  assert.equal(previews,1);
  assert.equal(image.url,url);
  assert.equal(bodies[0].input[0].content[1].image_url,"data:image/jpeg;base64,/9j/2Q==");
  assert.equal(bodies[1].messages[0].content[1].image_url.url,"data:image/jpeg;base64,/9j/2Q==");
});
