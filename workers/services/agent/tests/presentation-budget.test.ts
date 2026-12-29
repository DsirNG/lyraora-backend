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

test("PPT edits use an owned media ID and consume the same approval as new shots", async () => {
  const calls: unknown[] = [];
  const art = {budget:2,uploadedAsset:47};
  const tool = createPresentationTools({} as any,async()=>{},{
    async edit(u:number,c:number,v:number,input:any) {calls.push([u,c,v,input]); return {assetId:99};},
    async generate() {assert.fail("editing must not fall through to a paid generation");},
  } as any,undefined,"PPT",art).get("prepare_presentation_image")!;
  const run = (args:Record<string,unknown>) => tool.execute({userId:42,conversationId:7,runVersion:2,signal:new AbortController().signal} as any,{prompt:"extend the sky",...args});
  for (const sourceAssetId of [0,-1,3.4,"42",null]) await assert.rejects(run({sourceAssetId}));
  await assert.rejects(run({editLatestUpload:true,sourceAssetId:11}));
  const [first] = await Promise.all([run({sourceAssetId:11}),run({editLatestUpload:true}),run({})]);
  assert.equal((first.data as any).assetId,99);
  assert.deepEqual(calls,[11,47].map(imageAssetId=>[42,7,2,{imageAssetId,prompt:"extend the sky"}]));
  const checkpoint = presentationCheckpoint({...art,drafts:[],inspected:[]});
  assert.equal(checkpoint?.attempts,2);
  assert.equal(checkpoint?.firstAsset,99);
  assert.ok(!Object.hasOwn(checkpoint!,"uploadedAsset"));
});

test("missing uploads and denied media edits never trigger generation", async () => {
  let edits=0;
  const tool=createPresentationTools({} as any,async()=>{},{
    async edit(){ edits++;throw new Error("no owned media"); },
  } as any,undefined,"PPT",{budget:1}).get("prepare_presentation_image")!;
  const run=(args:Record<string,unknown>)=>tool.execute({signal:new AbortController().signal} as any,{prompt:"crop",...args});
  await assert.rejects(run({editLatestUpload:true}));
  await assert.rejects(run({sourceAssetId:22}));
  assert.deepEqual((await run({sourceAssetId:22})).data,{generated:false,remaining:0});
  assert.equal(edits,1);
});
