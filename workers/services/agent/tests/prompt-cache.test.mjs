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
