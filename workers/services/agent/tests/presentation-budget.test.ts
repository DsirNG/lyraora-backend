import test from "node:test";
import assert from "node:assert/strict";
import { presentationImageBudget } from "../src/services/agent-presentation-art.js";
import { createPresentationTools } from "../src/services/agent-presentation-tool-adapters.js";
import { presentationCheckpoint } from "../src/services/agent-tool-batch.js";

test("PPT image spending requires a matching quantity and estimate", () => {
  for (const text of ["制作高端 PPT，需要时生成图片","继续","不要确认PPT生图1张，预计5积分","确认PPT生图2张，预计5积分","确认PPT生图1张，预计5积分？"]) {
    assert.equal(presentationImageBudget(text),0);
  }
  assert.equal(presentationImageBudget("确认PPT生图1张，预计5积分"),1);
  assert.equal(presentationImageBudget("Approve PPT generation of 2 images, estimated 10 credits"),2);
});

test("free sourcing remains available and parallel or resumed shots share the approved limit",async () => {
  let calls = 0;
  const tools = (art:any) => createPresentationTools({} as any,async()=>{},{
    async generate(_u:number,_c:number,_v:number,input:any){assert.equal(input.count,undefined);calls++;return {assetId:99};}
  } as any,{} as any,"PPT",art);
  const free = tools({});
  assert.ok(free.has("search_presentation_images") && free.has("import_presentation_image"));
  const name = "prepare_presentation_image";
  assert.equal(free.has(name),false);
  const art = {budget:1};
  const context = {signal:new AbortController().signal} as any;
  const run = (tool:any) => tool.execute(context,{prompt:"library",count:9});
  const shot = tools(art).get(name);
  await Promise.all([run(shot),run(shot)]);
  const saved = presentationCheckpoint({...art,drafts:[],inspected:[]});
  await run(tools({...saved,budget:1}).get(name));
  assert.equal(calls,1);
});
