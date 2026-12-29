import assert from "node:assert/strict";
import test from "node:test";
import { estimatePromptTokens, prepareContext, toolData, type AgentInputMessage } from "../src/services/agent-context-engine.js";
import { PromptTrace } from "../src/services/agent-prompt-cache.js";
import { boundedToolEntries, groupHistoricalReceipts, historyWithoutRecoveredResults } from "../src/services/agent-tool-projection.js";
import { turnFixture } from "./support/turn-fixture.js";

const endpoint = { model: "gpt-6.3-astra", providerId: 23, apiStyle: "RESPONSES" as const,
  apiKey: "offline", baseUrl: "https://ai.apizn.com/v1",
  context: { promptCacheKey: true, cacheLayout: true, window: 128000, output: 8192, semantic: false } };
const small = { ...endpoint, context: { ...endpoint.context, window: 4096, output: 512 } };
const picture = (id: number, size: number, reviewEvidence: "current" | "superseded"): AgentInputMessage => ({
  role: "user", content: "Review for version " + id, reviewEvidence,
  attachments: [{ id: -1, size, name: "slide-1.jpg", url: "data:image/jpeg;base64," + btoa("sample" + id), contentType: "image/jpeg" }],
});

test("only previously sent reviews on the same keyed relay qualify, newest evidence wins at the byte and token limits", () => {
  const trace = new PromptTrace();
  const old = picture(1, 3 * 1024 * 1024, "superseded"), fresh = picture(2, 1024 * 1024, "current");
  const original = [old, fresh];
  const saved = structuredClone(original);
  const sent = { input: [], prompt_cache_key: "offline" };
  assert.equal(trace.reviewHistory(endpoint, original, true)[0].attachments, undefined);
  trace.compare(endpoint, sent, original);
  assert.deepEqual(trace.reviewHistory(endpoint, original, true), original);
  for (const other of [{ ...endpoint, providerId: 99 }, { ...endpoint, model: "gpt-6-luna" },
    { ...endpoint, apiStyle: "CHAT_COMPLETIONS" as const }, { ...endpoint, baseUrl: "https://example.test/" }]) {
    assert.equal(trace.reviewHistory(other, original, true)[0].attachments, undefined);
  }
  assert.equal(trace.reviewHistory(endpoint, original, false)[0].attachments, undefined);
  const large = [old, picture(2, 1024 * 1024 + 1, "current")];
  assert.deepEqual(trace.reviewHistory(endpoint, large, true).map(m => m.attachments?.length), [undefined, 1]);
  const limited = prepareContext(small, original, [], false, true);
  assert.equal(prepareContext(endpoint, original, []).messages[0].attachments, undefined);
  assert.deepEqual(limited.messages.map(m => m.attachments?.length), [undefined, 1]);
  assert.equal(limited.stats.omitted, 0);
  assert.equal(estimatePromptTokens(small, original, []).estimated, limited.stats.estimated);
  trace.compare(endpoint, sent, limited.messages);
  assert.equal(trace.reviewHistory(endpoint, original, true)[0].attachments, undefined);
  trace.compare(endpoint, { input: [] }, original);
  assert.equal(trace.reviewHistory(endpoint, original, true)[0].attachments, undefined);
  assert.deepEqual(original, saved);
});

function scene(version: number, overrides: Record<string, unknown> = {}): AgentInputMessage {
  const result = { id: "a".repeat(32), currentVersion: version, version, status: "completed", files: { pptxReady: true },
    deck: { title: "A", slides: [{ title: "A", notes: "base".repeat(1800) }, { title: "B", notes: "updated " + version }] },
    ...overrides };
  return { role: "tool", toolCallId: "read-" + version, presentationRead: true,
    ...toolData({ untrustedToolResult: { tool: "get_presentation", result } }, 60_000) };
}

test("a compressed, missing, stale, foreign or failed base can never supply omitted slide data", () => {
  const first = scene(1), next = scene(2);
  const project = (...messages: AgentInputMessage[]) => prepareContext(endpoint, messages, [], false, true);
  const compact = project(first, next);
  assert.match(compact.messages[1].content, /deckDelta/);
  assert.ok(compact.stats.raw < prepareContext(endpoint, [first, next], []).stats.raw);
  const tight = prepareContext(small, [first, next], [], false, true);
  assert.equal(tight.messages[0].content, first.compactContent);
  assert.equal(tight.messages[1].content, next.content);
  assert.equal(project(next).messages[0].content, next.content);
  for (const previous of [scene(1, { status: "failed" }), scene(1, { currentVersion: 2 }), scene(1, { id: "b".repeat(32) }),
    scene(1, { files: {} }), scene(1, { deck: { slides: [{ title: "A" }] } }), scene(3), { ...first, presentationRead: false },
    { ...first, role: "user" }, { ...first, content: "legacy" }, { ...first, content: first.compactContent! }]) {
    assert.equal(project(previous, next).messages[1].content, next.content);
  }
  assert.equal(prepareContext(endpoint, [first, next], []).messages[1].content, next.content);
});

test("cache-key rejection drops historical images and restores full scene data without dropping fresh evidence", async t => {
  const { runs } = turnFixture(t);
  const service = runs([]) as any;
  service.callModel.mock.restore();
  const trace = new PromptTrace("42:7", 1, 42);
  const old = picture(1, 20, "superseded"), fresh = picture(2, 20, "current");
  const input = [{ role: "system", content: "base policy clock", cacheBase: "base", cacheState: "", turnClock: "clock",
    timeZone: "UTC", presentationTurn: true }, { role: "user", content: "first", sentAt: new Date().toISOString(), turnBoundary: true },
    old, scene(1), fresh, scene(2)];
  trace.compare(endpoint, { input: [], prompt_cache_key: "offline" }, [old]);
  const bodies: any[] = [];
  t.mock.method(console, "info", () => {});
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    assert.equal(init.headers["session-id"], body.prompt_cache_key);
    if (bodies.length === 1) return Response.json({ error: { message: "Unknown field prompt_cache_key" } }, { status: 422 });
    return new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } });
  });
  await service.callModel([endpoint], input, async () => {}, new AbortController().signal, [], false, false, trace);
  assert.equal(bodies.length, 2);
  assert.match(JSON.stringify(bodies[0]), /deckDelta/);
  assert.doesNotMatch(JSON.stringify(bodies[1]), /prompt_cache|deckDelta/);
  assert.ok(JSON.stringify(bodies[0]).includes(old.attachments![0].url));
  assert.ok(!JSON.stringify(bodies[1]).includes(old.attachments![0].url));
  assert.ok(JSON.stringify(bodies[1]).includes(fresh.attachments![0].url));
  assert.equal(JSON.stringify(bodies[1]).split("base".repeat(1000)).length, 3);
});

test("receipt provenance survives unknown outcomes, compaction and partial journal deduplication", async t => {
  const { db, repo } = turnFixture(t);
  const insert = db.raw.prepare("INSERT INTO agent_event(conversation_id,run_version,event_type,data_content) VALUES(7,?,?,?)");
  const tool = "get_presentation";
  const row = (invocationId: string) => ({ invocationId, tool, result: { id: invocationId, runVersion: 99 } });
  insert.run(1, "tool_result", JSON.stringify(row("saved")));
  insert.run(1, "tool_result", JSON.stringify(row("ambiguous")));
  insert.run(1, "tool_unknown", JSON.stringify(row("ambiguous")));
  insert.run(2, "tool_result", JSON.stringify(row("completed")));
  insert.run(2, "tool_result", JSON.stringify({ ...row("extra"), inspection: { total: 3 } }));
  const { results, resultRuns } = await repo.recentToolSnapshot(7);
  assert.deepEqual(resultRuns, [1, 1, 2, 2]);
  const kept = historyWithoutRecoveredResults(results, ["saved", "completed"].map(name => ({ ...row(name), status: "SUCCEEDED" })),
    { runs: resultRuns, current: 2 });
  const groups = groupHistoricalReceipts(results, resultRuns, kept, 2, "history");
  assert.deepEqual(groups?.map(g => g.run), [1, 2]);
  assert.match(groups![0].content, /saved.*ambiguous.*outcomeUnknown/);
  assert.match(groups![1].content, /extra.*inspection/);
  assert.doesNotMatch(JSON.stringify(groups), /completed/);
  for (const invalid of [[1, 2], [2, 1, 2, 2], [1, 1, 2, 3], undefined]) {
    assert.equal(groupHistoricalReceipts(results, invalid, kept, 2, "history"), undefined);
  }
  const rows = Array.from({ length: 48 }, (_, i) => ({ ...row(String(i)), description: "x".repeat(1000) }));
  const entries = boundedToolEntries(rows, 1400);
  assert.ok(entries.length > 1 && entries.length < 40);
  for (const { index, result } of entries) assert.equal((result as any).invocationId, String(index));
  assert.ok(entries.some(({ result }) => (result as any).truncated));
  assert.ok(JSON.stringify(entries.map(e => e.result)).length <= 1400);
});

test("recovery compares only against a same-run baseline and never stores a checkpoint as the next turn's baseline", () => {
  const scope = "70:8";
  const input = [{ role: "user", content: "private" }];
  const ordinary = new PromptTrace(scope, 1, 70);
  ordinary.compare(endpoint, { input });
  ordinary.compare(endpoint, { input: [...input, "later"] });
  const recovery = new PromptTrace(scope, 1, 70, true);
  const report = recovery.compare(endpoint, { input: [...input, "evidence"] });
  assert.deepEqual([report.comparison, report.previousItems, report.sameItems], ["run-start", 1, 1]);
  assert.doesNotMatch(JSON.stringify(report), /private|evidence/);
  assert.equal(recovery.compare(endpoint, { input }).comparison, "previous");
  assert.equal(new PromptTrace(scope, 2, 70, true).compare(endpoint, { input }).comparison, "first");
  assert.equal(new PromptTrace(scope, 2, 70).compare(endpoint, { input }).comparison, "previous-turn");
  assert.equal(new PromptTrace("71:8", 1, 71, true).compare(endpoint, { input }).comparison, "first");
});

for (const model of ["gpt-6.3-astra", "gpt-6-luna"]) {
  test(model + " mixed handoff anchors the earlier PPT, then current request, current receipts and newest plan", () => {
    const ep = { ...endpoint, model };
    const current = { role: "user", content: "next", messageRun: 2, sentAt: new Date().toISOString() };
    const user = { ...current, messageRun: 1, content: "old" };
    const rows = [{ tool: "create_presentation", result: { id: "old-ppt" } }, { tool: "get_presentation", result: { id: "new-ppt" } }];
    const project = (count: number, state: string) => {
      const kept = rows.slice(0, count);
      const receipt = { role: "user", historyReceipt: true, turnBoundary: true, receiptRun: count, content: "fallback",
        receiptGroups: groupHistoricalReceipts(kept, [1, 2].slice(0, count), kept, 2, "history") };
      return new PromptTrace().project(ep, [
        { role: "system", content: "base policy briefclock" + state, turnClock: "clock", timeZone: "UTC",
          cacheBase: "base", cacheTurn: "brief", cacheState: state, presentationTurn: true },
        user, { role: "assistant", content: "answer" }, receipt, current,
        ...(count === 2 ? [{ role: "user", content: "verified", recoveredSteps: true }] : []),
      ]);
    };
    const initial = project(1, "old plan");
    const resumed = project(2, "new plan");
    assert.deepEqual(resumed.slice(0, initial.length - 1), initial.slice(0, -1));
    assert.equal(resumed.filter(m => m.content.includes("old-ppt")).length, 1);
    assert.equal(resumed.filter(m => m.content.includes("new-ppt")).length, 1);
    assert.match(resumed.at(-3)!.content, /new-ppt/);
    assert.deepEqual(resumed.slice(-2).map(m => [m.role, m.content]), [["user", "verified"], ["developer", "new plan"]]);
    assert.ok(!resumed.some(m => m.content.includes("fallback") || m.content.includes("old plan")));
  });
}
