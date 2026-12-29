import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { runAgentRunBatch } from "../src/agent-run-queue.js";
import { contextFor } from "../src/services/agent-context-engine.js";
import { call, turnFixture } from "./support/turn-fixture.js";

const id = "a".repeat(32);
const slide = { layout: "hero", title: "At 7 pm" };
const deck = { title: "Library", slides: [slide] };
const create = () => call("create_presentation", deck);
const read = () => call("get_presentation", { id });
const revise = (expectedVersion: number) => call("revise_presentation_slide", { id, expectedVersion, slideIndex: 0, slide });
const critique = JSON.stringify({ issues: [{ page: 1, defect: "Label hidden", fix: "Move the label" }] });
const question = "制作图书馆 PPT";
const follow = "总结一下刚才这份图书馆 PPT 的内容，先不要修改。";
const finished = (version: number) => ({
  id, version, conversationId: 7, currentVersion: version, status: "completed",
  deck: { ...deck, slides: [{ title: slide.title, layout: "canvas", elements: [] }] },
  files: { pptx: { id: version + 80, url: "https://example.test/deck.pptx" }, source: { id: 90 }, previews: [] },
  visualReview: { changed: [], remaining: [] },
});
type Body = { input: { role: string; content: string | Record<string, unknown>[] }[]; tools?: unknown[]; prompt_cache_key: string };

// Restore the real assembler, context budget, streaming parser and meter. Capture immutable
// copies at the network boundary so an in-place change cannot also alter the baseline.
function wire(t: TestContext, script: (string | ReturnType<typeof call>)[], model = "gpt-6.3-astra") {
  const { repo, runs, bills } = turnFixture(t);
  const service = runs([]);
  (service as any).callModel.mock.restore();
  const endpoint = { model, providerId: 91, baseUrl: "https://ai.apizn.com/v1", apiKey: "offline", apiStyle: "RESPONSES",
    context: contextFor('{"*":{"promptCacheKey":true,"cacheLayout":true}}', model) };
  (service as any).modelGateway.candidates = async () => ({ managed: true, endpoints: [endpoint] });
  const main: Body[] = [], reviews: Body[] = [], cache: Record<string, unknown>[] = [];
  let index = 0;
  t.mock.method(console, "info", (tag, data) => { if (tag === "agent.model.cache") cache.push(data); });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, endpoint.baseUrl + "/responses");
    const body = JSON.parse(init.body);
    assert.ok(body.prompt_cache_key);
    assert.equal(init.headers["session-id"], body.prompt_cache_key);
    const item = script[index++];
    assert.ok(item, "unexpected extra model call");
    (item === critique ? reviews : main).push(body);
    const event = typeof item === "string" ? { type: "response.output_text.delta", delta: item }
      : { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_" + index,
        name: item.name, arguments: item.arguments, call_id: "call_" + index } };
    const events = [event, { type: "response.completed", response: { id: "resp_" + index, prompt_cache_key: body.prompt_cache_key,
      usage: { input_tokens: 12000, output_tokens: 100, input_tokens_details: { cached_tokens: 0 } } } }];
    return new Response(events.map(e => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  });
  async function ask(content: string, files: unknown[] = []) {
    const version = (await repo.claimTurn(42, 7, content, files))!;
    assert.equal((await service.executeTurn(42, 7, version, () => {}, false)).ok, true);
    assert.equal((await repo.findOwnedConversation(42, 7))?.status, "ready");
  }
  return { service, main, reviews, cache, repo, bills, ask };
}

function prefix(a: Body, b: Body) {
  let count = 0;
  while (count < a.input.length && JSON.stringify(a.input[count]) === JSON.stringify(b.input[count])) count++;
  return count;
}
const images = (body: Body) => body.input.flatMap(m => Array.isArray(m.content)
  ? m.content.filter(part => part.type === "input_image").map(part => part.image_url) : []);

test("serialized PPT revisions preserve each sent prefix and never certify the new draft with an old image", async t => {
  const { service, main, reviews, bills, ask, cache, repo } = wire(t, [create(), read(), critique, revise(1),
    read(), critique, revise(2), read(), "已完成修订。", "已回顾 PPT。"]);
  let version = 1;
  const inspected: number[] = [], reads: number[] = [];
  Object.assign(service, { presentations: {
    async create() { return { id, version, status: "queued" }; },
    async action(_owner: number, _draft: string, action: string) {
      if (action === "revise") return { id, version: ++version, status: "queued" };
      reads.push(version);
      return finished(version);
    },
    async reviewPages(_owner: number, _conversation: number, _draft: string, v: number) {
      inspected.push(v);
      return [new Uint8Array([255, 216, 255, 224, v, 255, 217])];
    },
  } });
  await ask(question);
  await ask(follow);
  assert.deepEqual([reads, inspected], [[1, 2, 3], [1, 2]]);
  assert.deepEqual([main.length, reviews.length, bills.length, new Set(bills).size], [8, 2, 10, 10]);
  assert.ok(reviews.every(r => !r.tools && r.prompt_cache_key !== main[0].prompt_cache_key));
  assert.ok(main.every(body => body.prompt_cache_key === main[0].prompt_cache_key));
  for (const body of main.slice(1)) assert.deepEqual(body.tools, main[0].tools);
  const previous = main.slice(0, 6);
  assert.deepEqual(previous.map((body, i) => prefix(body, main[i + 1])), previous.map(body => body.input.length));
  assert.deepEqual(main.map(body => images(body).length), [0, 0, 1, 1, 2, 2, 2, 0]);
  assert.deepEqual(images(main[6]), reviews.flatMap(images));
  assert.equal(new Set(images(main[6])).size, 2);
  for (const [i, v] of [[2, 1], [4, 2]]) {
    const issue = main[i].input.findLast(m => Array.isArray(m.content) && m.content.some(p => p.type === "input_image"))!;
    const text = String((issue.content as Record<string, unknown>[])[0].text);
    assert.ok(text.includes(id) && text.includes('"version":' + v) && text.includes("Move the label"));
    assert.match(JSON.stringify(main[i + 1].input.slice(main[i].input.length)), /supersed|earlier.*review/i);
  }
  assert.match(JSON.stringify(main[6].input), /0 of 1/);
  assert.doesNotMatch(JSON.stringify([main[7], cache, await repo.listEventsAfter(7, 1, 0)]), /data:image|Move the label/);
  assert.ok(!JSON.stringify(cache).includes(main[0].prompt_cache_key));
  assert.equal(prefix(main[6], main[7]), main[0].input.findIndex(item => item.content === question) + 1);
  assert.ok(main[7].input.some(item => item.content === follow));
});

test("ordinary follow-up still reuses the entire first request", async t => {
  const { main, ask } = wire(t, ["三种状态。", "凝固。"]);
  await ask("请用一句话介绍水的三态。");
  await ask("请再用一句话举个凝固的例子。");
  assert.equal(main.length, 2);
  assert.equal(prefix(main[0], main[1]), main[0].input.length);
  assert.equal(main[0].prompt_cache_key, main[1].prompt_cache_key);
});

for (const model of ["gpt-6.3-astra", "gpt-6-luna"]) {
  test(model + " follows the original authorized file across turns, refreshing memories and dropping revoked inputs", async t => {
    const { main, service, ask } = wire(t, ["已阅读。", "已核对。", "无法访问该附件。"], model);
    let round = 0;
    const original = "synthetic reference ".repeat(360);
    Object.assign(service, {
      presentations: {},
      memory: { async context() { return "- [FACT note] memory-" + ++round; } },
      attachments: { async resolveForModel(owner: number, ids: number[]) {
        assert.deepEqual([owner, ids], [42, [12]]);
        return round < 3 ? [{ id: 12, name: "details.txt", size: original.length, url: "https://example.test/private",
          contentType: "text/plain", model: { kind: "text", text: original } }] : [];
      } },
    });
    await ask(question, [{ id: 12 }]);
    await ask(follow);
    await ask("再帮我核对一次这份图书馆 PPT 的要点。");
    assert.equal(main.length, 3);
    const firstFile = main[0].input.findIndex(item => JSON.stringify(item).includes(original));
    assert.ok(firstFile >= 1);
    assert.equal(prefix(main[0], main[1]), firstFile + 1);
    assert.ok(!JSON.stringify(main[2]).includes(original));
    for (const [i, body] of main.entries()) {
      assert.deepEqual(JSON.stringify(body).match(/memory-[123]/g), ["memory-" + (i + 1)]);
      assert.doesNotMatch(JSON.stringify(body), /cacheTurn|receiptGroups|reviewEvidence|presentationRead/);
    }
  });
}

test("new tool results on turn two do not relocate the receipts, answer or question of turn one", async t => {
  const { main, service, ask, repo } = wire(t, [create(), read(), "已生成。", read(), "已核对。", "已总结。"]);
  let reads = 0;
  Object.assign(service, { presentations: {
    async create() { return { id, version: 1, status: "queued" }; },
    async action() { return { ...finished(1), auditId: "lookup-" + ++reads }; },
  } });
  await ask(question);
  await ask(follow);
  await ask("再总结一次这份图书馆 PPT，不要修改。");
  assert.deepEqual((await repo.recentToolSnapshot(7)).resultRuns, [1, 1, 2]);
  const [second, third] = [main[3], main[5]];
  const end = second.input.findIndex(item => item.content === follow);
  assert.ok(end > 0);
  assert.equal(prefix(second, third), end + 1);
  const position = (label: string) => third.input.findIndex(item => JSON.stringify(item).includes(label));
  assert.ok(position("已生成。") < position("lookup-1") && position("lookup-1") < end);
  assert.ok(position("lookup-2") > end);
  for (const label of ["lookup-1", "lookup-2"]) {
    assert.equal(third.input[position(label)].role, "user");
    assert.equal(JSON.stringify(third.input).split(label).length, 2);
  }
});

test("changed-slide wire receipts keep an exact full base and preserve all current metadata and UI scenes", async t => {
  const { main, service, repo, ask } = wire(t, [create(), read(), revise(1), read(), revise(2), read(), "已修订。"]);
  const unchanged = { title: "Details", layout: "canvas", notes: "retained material ".repeat(100),
    elements: [{ type: "text", text: "Always visible", x: 20, y: 40, width: 500, height: 80 }] };
  const render = (v: number) => ({ ...finished(v), deck: { title: "Library " + v, theme: "paper", slides: [
    { ...unchanged, title: "Opening", notes: "revision " + v, sources: [{ title: "Notes", url: "https://example.test/" + v }] },
    unchanged, { ...unchanged, title: "Closing", notes: v === 3 ? "new note" : "original note" },
  ] } });
  let version = 1;
  Object.assign(service, { presentations: {
    async create() { return { id, version, status: "queued" }; },
    async action(_owner: number, _draft: string, action: string) {
      return action === "revise" ? { id, version: ++version, status: "queued" } : render(version);
    },
  } });
  await ask(question);
  assert.equal(main.length, 7);
  const outputs = main.at(-1)!.input.flatMap(item => {
    if (typeof item.content !== "string" || !item.content.startsWith("Tool output for call_id=")) return [];
    const entry = JSON.parse(item.content.slice(item.content.indexOf("\n") + 1)).untrustedToolResult;
    return entry.tool === "get_presentation" ? [entry.result] : [];
  });
  assert.equal(outputs.length, 3);
  assert.deepEqual(outputs[0].deck, render(1).deck);
  for (const v of [2, 3]) {
    const result = outputs[v - 1];
    const delta = result.deckDelta;
    assert.ok(delta && !result.deck);
    assert.equal(delta.baseVersion, 1);
    assert.deepEqual(delta.changedSlides.map((p: any) => p.slideIndex), v === 2 ? [0] : [0, 2]);
    const slides = [...outputs[0].deck.slides];
    for (const { slideIndex, slide } of delta.changedSlides) slides[slideIndex] = slide;
    assert.deepEqual({ ...delta.properties, slides }, render(v).deck);
    assert.ok(JSON.stringify(delta).length < JSON.stringify(render(v).deck).length / 2);
    assert.equal(result.files.pptxReady, true);
  }
  for (let i = 1; i < main.length; i++) assert.equal(prefix(main[i - 1], main[i]), main[i - 1].input.length);
  const events = (await repo.listEventsAfter(7, 1, 0)).filter(e => e.eventType === "tool_result")
    .map(e => JSON.parse(e.dataContent)).filter(e => e.tool === "get_presentation");
  assert.deepEqual(events.map(row => row.result.deck), [1, 2, 3].map(v => render(v).deck));
  assert.doesNotMatch(JSON.stringify(await repo.recentToolResults(7)), /deckDelta|retained material/);
});

for (const withFile of [false, true]) {
  test("queue recovery preserves the original PPT request and runs each action once, file=" + withFile, async t => {
    const progress = Array.from({ length: 12 }, (_, i) => call("report_presentation_progress", { message: "整理资料 " + i }));
    const { repo, service, main, cache, bills } = wire(t, [create(), ...progress, read(), "已完成。"]);
    const work = { userId: 42, conversationId: 7, runVersion: 1, deepThinking: false, language: {} };
    await repo.claimTurn(42, 7, question, withFile ? [{ id: 12 }] : [], { dispatch: work });
    let resolved = 0, created = 0, reads = 0, enqueued = 0;
    Object.assign(service, {
      attachments: { async resolveForModel(owner: number, ids: number[]) {
        assert.deepEqual([owner, ids], [42, [12]]);
        resolved++;
        return [{ id: 12, name: "report.txt", size: 6000, url: "https://example.test/file", contentType: "text/plain",
          model: { kind: "text", text: "abcdef".repeat(1000) } }];
      } },
      presentations: {
        async create() { created++; return { id, version: 1, status: "queued" }; },
        async action() { reads++; return finished(1); },
      },
    });
    const deliver = () => runAgentRunBatch({
      queue: "test", messages: [{ body: work, ack() {}, retry() { assert.fail("unexpected retry"); } }],
    }, { runs: service, approvals: {} as any, async enqueue() { enqueued++; return true; } }, { waitUntil() {} });
    await deliver();
    const split = main.length;
    assert.ok(split > 1 && split < 15 && enqueued === 1);
    await deliver();
    await deliver(); // at-least-once delivery after completion
    assert.equal((await repo.findOwnedConversation(42, 7))?.status, "ready");
    assert.deepEqual([created, reads, enqueued, resolved], [1, 1, 1, withFile ? 2 : 0]);
    assert.deepEqual([main.length, bills.length, new Set(bills).size], [15, 15, 15]);
    assert.ok(bills[split].includes("recovery:"));
    const first = main[0], recovered = main[split];
    assert.equal(recovered.prompt_cache_key, first.prompt_cache_key);
    assert.deepEqual(recovered.tools, first.tools);
    assert.equal(prefix(first, recovered), first.input.length);
    assert.match(JSON.stringify(recovered.input.slice(first.input.length)), /Recovered completed steps/);
    assert.equal(cache[split].recoveryStart, true);
    assert.equal(cache.filter(row => row.recoveryStart).length, 1);
  });
}
