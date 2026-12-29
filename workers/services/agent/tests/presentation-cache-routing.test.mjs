import assert from "node:assert/strict";
import test from "node:test";
import { AgentRunService } from "../.test-build/services/agent-run-service.js";
import { createPresentationTools, presentationTopicBrief } from "../.test-build/services/agent-presentation-tool-adapters.js";

function replay(t, model, samples) {
  const sent = [], logs = [], charges = [];
  const endpoint = { providerId: 91, baseUrl: "https://ai.apizn.com/v1", apiKey: "offline", model,
    apiStyle: "RESPONSES", context: { window: 128000, output: 8192, cacheLayout: true, promptCacheKey: true } };
  t.mock.method(console, "info", (event, data) => {
    if (event === "agent.model.cache") logs.push(data);
  });
  t.mock.method(globalThis, "fetch", async (_, init) => {
    const body = JSON.parse(init.body);
    const { cached, echo = body.prompt_cache_key } = samples[sent.length];
    sent.push(body);
    assert.match(body.prompt_cache_key, /^[a-f0-9]{64}$/);
    assert.equal(init.headers["session-id"], body.prompt_cache_key);
    const response = { prompt_cache_key: echo, usage: { input_tokens: 10781, output_tokens: 42,
      input_tokens_details: { cached_tokens: cached } } };
    const events = [{ type: "response.output_text.delta", delta: "ok" }, { type: "response.completed", response }];
    return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  });
  async function run(conversation, topic, recovered = false) {
    const service = new AgentRunService({}, {}, { async chargeTokens(charge) { charges.push(charge); } });
    const call = service.modelForTurn(42, conversation, 1, recovered ? "recovery:1" : "");
    const state = presentationTopicBrief(topic);
    const messages = [
      { role: "system", cacheBase: "rules", content: "rules policy clock" + state, cacheState: state,
        presentationTurn: true, turnClock: "clock", timeZone: "UTC" },
      { role: "user", turnBoundary: true, sentAt: new Date(Date.now() - (recovered ? 220000 : 0)).toISOString(), content: topic },
    ];
    if (recovered) messages.push({ role: "user", content: "saved steps", recoveredSteps: true });
    const tools = createPresentationTools({}, async () => {}, undefined, undefined, topic, {}, true);
    await call("", [endpoint], messages, async () => {}, new AbortController().signal,
      Array.from(tools.values(), tool => tool.definition()));
  }
  return { run, sent, logs, charges };
}

for (const model of ["gpt-6.3-astra", "gpt-6-luna"]) {
  test(model + " PPT keeps cache affinity across topics and recovery, and counts a zero hit exactly once", async t => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const { run, sent, logs, charges } = replay(t, model, [{ cached: 10112 }, { cached: 0 }, { cached: 10112 }]);
    await run(1, "季度财报");
    now += 220000;
    await run(2, "数学课件");
    now += 220000;
    await run(2, "数学课件", true);
    assert.equal(sent.length, 3);
    assert.equal(new Set(sent.map(body => body.prompt_cache_key)).size, 1);
    for (const body of sent) {
      assert.deepEqual(body.tools, sent[0].tools);
      assert.equal(body.prompt_cache_options?.prewarm, undefined);
    }
    assert.match(JSON.stringify(sent[1].input), /独立练习/);
    assert.doesNotMatch(JSON.stringify(sent[0].input), /独立练习/);
    assert.deepEqual(logs.map(log => log.status), ["hit", "miss", "hit"]);
    for (const log of logs.slice(1)) {
      assert.equal(log.routeGapMs, 220000);
      assert.equal(log.policySame, true);
      assert.equal(log.schemasSame, true);
      assert.equal(log.cacheKeyEcho, "match");
    }
    assert.deepEqual(charges.map(charge => charge.cachedTokens), [10112, 0, 10112]);
    assert.equal(new Set(charges.map(charge => charge.bizKey)).size, 3);
    assert.ok(!JSON.stringify(logs).includes(sent[0].prompt_cache_key));
  });
}

test("Astra PPT distinguishes missing usage details from a zero hit even when the echoed key changes", async t => {
  const { run, logs, sent } = replay(t, "gpt-6.3-astra", [{ echo: "other-route" }, { echo: null, cached: 0 }]);
  await run(3, "产品介绍");
  await run(4, "季度财报");
  assert.equal(sent.length, 2);
  assert.deepEqual(logs.map(log => [log.cacheKeyEcho, log.status, log.cachedTokens]),
    [["different", "unreported", null], ["null", "miss", 0]]);
  assert.ok(!JSON.stringify(logs).includes("other-route"));
});
