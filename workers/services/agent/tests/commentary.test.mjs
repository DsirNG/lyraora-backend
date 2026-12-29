import { test } from "node:test";
import assert from "node:assert/strict";
import { splitCommentary, draftSlides, commentaryChannel, planFinding } from "../.test-build/services/agent-commentary.js";
import { consumeChatStream } from "../.test-build/services/agent-run-service.js";
import { ClientRefusals, providerDenial } from "../.test-build/services/agent-provider-denial.js";

test("split only the opening progress frame, even across model chunks", async () => {
  const answer = [], updates = [];
  const stream = splitCommentary(async d => answer.push(d), async u => updates.push(u));
  for (const part of ["  <up", "date>我先核对", "原始数据。</up", "date>正文", "结束"]) await stream.push(part);
  await stream.finish();
  assert.deepEqual(updates, [{message:"我先核对原始数据。"}]);
  assert.equal(answer.join(""), "正文结束");
  const normal = splitCommentary(async d => answer.push(d), async () => assert.fail());
  await normal.push("hello");
  assert.equal(answer.at(-1),"hello");
});

test("count draft pages from complete objects only, report only new milestones", async () => {
  const slide = JSON.stringify({title:'test } " [', elements:[{text:"{x}"}]});
  const partial = '{"slides":['+slide+',{"title":';
  assert.equal(draftSlides(partial),1);
  assert.equal(draftSlides('{"slides":[{"title":"incomplete'),0);
  const output = [];
  let time=0;
  const channel = commentaryChannel(async update=>output.push(update),()=>time);
  await channel.notify({message:"核对资料。"});
  await channel.draft(partial);
  time=26000;
  await channel.notify({message:"核对资料！"});
  await channel.draft(partial);
  time=60000;
  await channel.draft(partial);
  await channel.notify({stage:"submitted",count:2,title:"季报"});
  await channel.notify({stage:"submitted",count:2,title:"季报"});
  assert.deepEqual(output,[{message:"核对资料。"},{stage:"draft",count:1,title:""},{stage:"submitted",count:2,title:"季报"}]);
});

test("new findings require a recorded plan transition and are not repeated on recovery", async () => {
  const first = { title: "核对数据", status: "IN_PROGRESS" };
  const next = [ { ...first, status: "DONE", note: "120 人试饮，30 人购买，转化率 25%。" },
    { title: "制作幻灯片", status: "IN_PROGRESS" } ];
  assert.equal(planFinding([], next), undefined);
  assert.equal(planFinding(next, next), undefined);
  assert.equal(planFinding([first], [next[0]]), undefined);
  assert.equal(planFinding([first], next), next[0].note);
  const updates = [];
  const stage = { stage: "inspecting", count: 3, title: "试饮复盘" };
  let time = 15000;
  const channel = commentaryChannel(async u => updates.push(u), () => time,
    [stage, {message:"我先核对数据。"}].map(content => ({ content: JSON.stringify(content), createdAt: new Date(0).toISOString() })));
  assert.equal(channel.lastMessage(), "我先核对数据。");
  await channel.notify(stage);
  await channel.notify({ message: "我会先核对一下数据。" });
  await channel.finding(planFinding([first], next));
  time = 50000;
  await channel.notify({message:"我先核对数据！"});
  await channel.finding("query_media_assets");
  await channel.finding("Use https://example.com/");
  assert.deepEqual(updates, [{message: next[0].note}]);
  await channel.draft('{"slides":[{"title":"试饮情况"},{"title":"半页');
  assert.deepEqual(updates.at(-1), {stage:"draft", count:1, title:"试饮情况"});
});

test("split oversized or unsafe updates do not leak a suffix into the answer", async () => {
  for (const unsafe of ["x".repeat(800), "https://example.com/private", "get_presentation"]) {
    const answer = [];
    const stream = splitCommentary(async d => answer.push(d), async () => assert.fail());
    for (const part of ["<update>" + unsafe, " sensitive</u", "pdate>Result"]) await stream.push(part);
    await stream.finish();
    assert.equal(answer.join(""), "Result");
  }
});

test("only complete public headings drive live activity during a slow stream, never reasoning or partial output", async () => {
  let clock = 0;
  const observed = [];
  const channel = commentaryChannel(async () => assert.fail(), () => clock, [], async title => observed.push(title));
  const stream = new ReadableStream({start(controller) {
    for (const event of [
      {type:"response.reasoning_text.done", text:"**private**"},
      {type:"response.reasoning_summary_text.delta", delta:"**partial"},
      {type:"response.reasoning_summary_part.done", part:{type:"reasoning_text", text:"**private**"}},
      {type:"response.reasoning_summary_text.done", text:"**query_media_assets**"},
      {type:"response.reasoning_summary_text.done", text:"**核对试饮数据**"},
      {type:"response.reasoning_summary_part.done", part:{type:"summary_text", text:"**核对试饮数据**"}},
      {type:"response.reasoning_summary_text.done", text:"**调整版面**"},
    ]) controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n"));
    controller.close();
  }});
  clock = 25000;
  await consumeChatStream(new Response(stream), {apiStyle:"RESPONSES"}, async () => assert.fail(), undefined, undefined, channel);
  assert.deepEqual(observed, ["核对试饮数据"]);
  clock = 50000;
  await channel.activity("**核对试饮数据**");
  await channel.activity("No heading");
  await channel.activity("**Adjusting the chart**");
  assert.deepEqual(observed, ["核对试饮数据", "Adjusting the chart"]);
});

test("only the explicit upstream client refusal triggers scoped exclusion", async () => {
  assert.equal(await providerDenial(new Response('{"error":{"code":"client_not_allowed"}}')), "client_not_allowed");
  assert.equal(await providerDenial(new Response("unrecognized")), "unknown");
  const chunks = new ReadableStream({start(ctrl) {
    for (const s of ['{"error":', '{"code":"client_', 'not_allowed"}}']) ctrl.enqueue(new TextEncoder().encode(s));
    ctrl.close();
  }});
  assert.equal(await providerDenial(new Response(chunks)), "client_not_allowed");
});

test("refused clients are scoped to the user, provider, model and protocol, with a bounded cool-off", () => {
  const a = {providerId: 5, model: "test", apiStyle: "RESPONSES"};
  const b = {...a, providerId: 7};
  let time = 1;
  const run = id => new ClientRefusals(id, () => time);
  const current = run(1);
  current.reject(a);
  assert.equal(current.skip(a, [a, b]), true);
  assert.equal(current.skip(a, [a]), false);
  assert.equal(run(2).skip(a, [a, b]), false);
  assert.equal(run(1).skip(a, [a, b]), true);
  assert.equal(run(1).skip({...a, model: "different"}, [a, b]), false);
  assert.equal(run(1).skip({...a, apiStyle: "CHAT_COMPLETIONS"}, [a, b]), false);
  time += 120001;
  assert.equal(run(1).skip(a, [a, b]), false);
  assert.equal(current.skip(a, [a, b]), true);
  current.accepted(a);
  assert.equal(current.skip(a, [a, b]), false);
});
