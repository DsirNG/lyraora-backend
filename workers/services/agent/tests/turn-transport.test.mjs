import test from "node:test";
import assert from "node:assert/strict";
import { needsBackgroundTurn } from "../.test-build/services/agent-turn-transport.js";
import { providerDenial } from "../.test-build/services/agent-provider-denial.js";

test("background routing covers artifacts, explicit tools and short continuations", () => {
  const route = (content, options = {}) => needsBackgroundTurn({content, attachments: [], ...options});
  for (const text of ["你好", "解释一下光合作用", "What is a closure?", "帮我翻译这句话"]) {
    assert.equal(route(text), false, text);
  }
  for (const text of ["来个PPT", "make a slide deck", "画只猫", "generate an image", "继续", "改一下第3页", "生成一份PDF"]) {
    assert.equal(route(text), true, text);
  }
  assert.ok(route("看看", {attachments: [{}]}));
  assert.ok(route("go", {requestedTools: ["image_edit"]}));
  assert.ok(route("go", {requestedCapabilities: ["modeling"]}));
});

test("403 hints are fixed categories even when upstream echoes sensitive fields", async () => {
  for (const [text, hint] of [["IP not allowed", "source_ip"], ["model access denied", "model_access"],
    ["invalid_api_key", "credential"], ["cf-error-details", "edge_block"], ["denied", "unknown"]]) {
    assert.equal(await providerDenial(new Response(text + " secret-token", {status:403})), hint);
  }
  assert.equal(await providerDenial(new Response(new ReadableStream({}), {status:403})), "unknown");
});
