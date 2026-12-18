import { AgentToolRouter } from "../.test-build/services/agent-tool-router.js";
import test from "node:test";
import assert from "node:assert/strict";
import { cacheMetrics, projectPrompt, PromptTrace } from "../.test-build/services/agent-prompt-cache.js";
import { contextFor } from "../.test-build/services/agent-context-engine.js";

test("prompt cache: unreported, zero, positive and invalid are different", () => {
  assert.deepEqual(cacheMetrics(100, undefined), { status: "unreported", inputTokens: 100, cachedTokens: null, hitRatio: null });
  assert.equal(cacheMetrics(100, 0).status, "miss");
  assert.equal(cacheMetrics(100, 90).hitRatio, .9);
  assert.equal(cacheMetrics(100, 101).status, "invalid");
  assert.equal(cacheMetrics(0, 0).hitRatio, null);
});

test("prompt cache: context override rolls back and projections never mutate fallback inputs", () => {
  const original = [{role:"system", content:"rules\ntime",cacheBase:"rules"}, {role:"user",content:"request",turnBoundary:true}];
  const endpoint = {model:"gpt-6.3-astra",apiStyle:"RESPONSES"};
  const context = contextFor('{"*":{"cacheLayout":true},"gpt-6.3-astra":{"cacheLayout":false}}',endpoint.model);
  assert.equal(projectPrompt({...endpoint,context},original),original);
  assert.equal(projectPrompt({...endpoint,model:"compatible"},original),original);
  assert.equal(projectPrompt(endpoint,original)[1].role,"developer");
  assert.equal(original[0].content,"rules\ntime");
  assert.equal(projectPrompt({...endpoint,apiStyle:"CHAT_COMPLETIONS"},original).at(-1),original[1]);
});

test("prompt cache: diagnostics compare wire sections locally without exposing text", () => {
  const trace = new PromptTrace();
  const endpoint = {model:"test",apiStyle:"RESPONSES",providerId:1};
  const input = [{role:"user",content:"private"}];
  assert.equal(trace.compare(endpoint,{input}).comparison,"first");
  const result = trace.compare(endpoint,{input:[...input,{role:"assistant",content:"done"}],tools:[{name:"additional"}]});
  assert.equal(result.sameItems,1);
  assert.equal(result.toolsChanged,true);
  assert.equal(trace.compare(endpoint,{input:[{role:"user",content:"changed"}]}).sameItems,0);
  assert.equal(new PromptTrace().compare(endpoint,{input}).comparison,"first");
  assert.doesNotMatch(JSON.stringify(result),/private|additional/);
});

test("prompt cache: changing turn policy and clock preserve Responses instructions and history", () => {
  const endpoint = { model: "gpt-6.3-astra", apiStyle: "RESPONSES" };
  const history = [{role:"user",content:"earlier"}, {role:"assistant",content:"answer"}];
  const original = [{role:"system", cacheBase:"rules", content:"rules A 10:00"}, ...history];
  assert.equal(projectPrompt(endpoint, original), original);
  for (const turn of [" A 10:00", " B 10:01"]) {
    const current = {role:"user",content:"continue",turnBoundary:true};
    const projected = projectPrompt(endpoint, [{...original[0],content:"rules"+turn}, ...history, current]);
    assert.equal(projected[0].content, "rules");
    assert.deepEqual(projected.slice(1), [...history, {role:"developer",content:turn}, current]);
  }
});

test("prompt cache: discovery order cannot move optional tools ahead of common tools", () => {
  const tools = ["query_posts", "recall_memory", "read_skill", "publish_post"].map(name => ({name, parameters:{}}));
  const names = (list, text) => new AgentToolRouter(list, text).visible().map(t => t.name);
  const common = names(tools, "hello");
  const article = names(tools, "article");
  assert.deepEqual(article, names([...tools].reverse(), "article"));
  assert.deepEqual(article, [...common,"query_posts"]);
  assert.ok(!article.includes("publish_post"));
});

test("prompt cache: compare adjacent initial turns only, scoped by user and conversation", async () => {
  const endpoint = {model:"x", providerId:1, apiStyle:"RESPONSES"};
  const a = new PromptTrace("1:22", 1), b = new PromptTrace("1:22", 2), other = new PromptTrace("2:22", 2);
  const payload = {instructions:"stable", input:["history", "clock A"]};
  a.compare(endpoint, payload);
  a.compare(endpoint, {input:["continuation"]});
  const diff = b.compare(endpoint, {...payload,input:["history", "clock B"],tools:["new"]});
  assert.equal(diff.comparison, "previous-turn");
  assert.equal(diff.sameItems, 1);
  assert.equal(diff.toolsChanged, true);
  assert.equal(diff.instructionsChanged, false);
  assert.equal(other.compare(endpoint,payload).comparison,"first");
  assert.equal(await a.routingKey(endpoint), undefined);
  endpoint.context = contextFor('{"x":{"promptCacheKey":true}}', "x");
  const key = await a.routingKey(endpoint);
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(await b.routingKey(endpoint), key);
  assert.notEqual(await other.routingKey(endpoint), key);
});

test("Luna Responses keeps the configured history prefix stable across clock changes", async () => {
  const { readFileSync } = await import("node:fs");
  const { default: ts } = await import("typescript");
  const raw = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const config = ts.parseConfigFileTextToJson("wrangler.jsonc", raw).config.vars.AGENT_MODEL_CONTEXT;
  const model = "gpt-6-luna";
  const context = contextFor(config, model);
  assert.equal(context.window, 1050000);
  assert.equal(context.output, 128000);
  assert.equal(context.semantic, true);
  assert.equal(contextFor(config, "compatible").promptCacheKey, undefined);
  for (const name of [model, "gpt-6.3-astra", "gpt-6-other", "gpt-5.1"]) {
    const settings = contextFor(config, name);
    assert.equal(settings.cacheLayout, true);
    assert.equal(settings.promptCacheKey, true);
    const endpoint = {model:name, context:settings, apiStyle:"RESPONSES", providerId:1};
    assert.match(await new PromptTrace("session").routingKey(endpoint), /^[a-f0-9]{64}$/);
  }
  const turn = clock => projectPrompt({model, context, apiStyle:"RESPONSES"}, [
    {role:"system", content:"rules" + clock, cacheBase:"rules"},
    {role:"user", content:"history"},
    {role:"assistant", content:"answer"},
    {role:"user", content:"next", turnBoundary:true},
  ]);
  const first = turn("10:17");
  assert.equal(first[0].content, "rules");
  assert.deepEqual(first.slice(0, 3), turn("10:18").slice(0, 3));
  assert.deepEqual(first[3], {role:"developer", content:"10:17"});
  assert.equal(first[4].content, "next");
});

for (const apiStyle of ["RESPONSES", "CHAT_COMPLETIONS"]) {
  test(apiStyle + " appends state changes without rewriting prior tool exchanges", () => {
    const trace = new PromptTrace();
    const endpoint = { model: "gpt-6.3-astra", apiStyle };
    const turn = [{role:"user",content:"request",turnBoundary:true}];
    const input = state => [{role:"system",content:"rules clock" + state,cacheBase:"rules",cacheState:state}, ...turn];
    const first = trace.project(endpoint, input("plan"));
    turn.push({role:"assistant",content:"call"}, {role:"tool",content:"result"});
    const second = trace.project(endpoint, input("failure"));
    assert.deepEqual(second.slice(0,first.length),first);
    assert.match(second.at(-1).content,/failure$/);
    turn.push({role:"assistant",content:"retry"});
    const third = trace.project(endpoint, input(""));
    assert.deepEqual(third.slice(0,second.length),second);
    assert.deepEqual(trace.project(endpoint, input("")),third);
    const fallback = input("latest");
    assert.equal(trace.project({...endpoint,context:{cacheLayout:false}},fallback),fallback);
    turn.splice(1,2);
    assert.deepEqual(trace.project(endpoint,input("latest")),projectPrompt(endpoint,input("latest")));
  });
}
