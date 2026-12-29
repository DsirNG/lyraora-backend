import test from "node:test";
import assert from "node:assert/strict";
import { runAgentRunBatch } from "../src/agent-run-queue.js";
import { presentationCheckpoint, readToolBatch } from "../src/services/agent-tool-batch.js";
import { call, turnFixture } from "./support/turn-fixture.js";
import { inspectPreviews, paletteReview, unfinishedPresentationArt } from "../src/services/agent-presentation-art.js";
import { parsePresentationDeck } from "../src/services/agent-presentation-validation.js";
import { normalizePresentationDraft } from "../src/services/agent-presentation-preparation.js";
import { validateAgainstJsonSchema } from "../src/services/agent-json-schema.js";
import { PRESENTATION_TOOLS } from "../src/services/agent-presentation-tool-adapters.js";
import { designReview } from "../src/services/agent-presentation-design.js";
import { compactPresentationResult, projectPresentationObservation } from "../src/services/agent-tool-projection.js";

const id = "a".repeat(32);
const style = "Warm oak, indirect daylight";
const palette = { background:"#FEFEFE", foreground:"#202020", muted:"#414141", accent:"#886611", surface:"#FFFDEA" };
const delivered = {id,version:1,status:"completed",files:{
  pptx:{id:80,url:"https://example.test/deck.pptx"},
  previews:[{id:81,name:"page.png",contentType:"image/png",size:4,url:"https://example.test/page.png"}],
}};
const attachments = {async readOwned(){return {contentType:"image/png",bytes:new Uint8Array([137,80,78,71])};}};

test("a typeset hero, long label and shorthand ellipses reach creation without losing the scene", async t=>{
  const { repo, runs } = turnFixture(t);
  const turn = (await repo.claimTurn(42,7,"制作图书馆 PPT",[]))!;
  const box={x:40,y:100,width:120,height:50};
  const label="ARCHITECTURAL DESIGN PROPOSAL";
  const cover={layout:"hero",title:"Library",kicker:label,notes:"Concept",elements:[
    {...box,type:"image",assetId:71},{...box,type:"text",text:"Library",fontSize:24}]};
  const draft={title:"Library",slides:[cover,{layout:"canvas",title:"Courtyard",elements:[{...box,type:"ellipse",fill:"#123456"}]}]};
  const service=runs([[call("create_presentation",draft)],[call("get_presentation",{id})],"已完成。"]);
  let created=0;
  Object.assign(service,{presentations:{
    async create(_u:number,_c:number,_key:string,deck:any){
      created++;
      assert.equal(deck.slides[0].layout,"canvas");
      assert.equal(deck.slides[0].notes,"Concept\n\n"+label);
      assert.deepEqual(deck.slides[0].elements,cover.elements);
      assert.equal(deck.slides[1].elements[0].shape,"ellipse");
      return {id,version:1,status:"queued"};
    },async action(){return delivered;}
  }});
  await service.executeTurn(42,7,turn,()=>{},"low");
  assert.equal(created,1);
  assert.equal((await repo.findOwnedConversation(42,7))?.status,"ready");
});

test("draft normalization keeps strict field limits, conflicts and unknown shape types visible to validation",()=>{
  const schema=PRESENTATION_TOOLS.find(t=>t.name==="create_presentation")!.parameters;
  for(const invalid of [{kicker:"x".repeat(29),notes:"n".repeat(2000)},{kicker:"y".repeat(121)},
    {elements:[{type:"ellipse",shape:"rect",x:0,y:0,width:10,height:10}]},
    {elements:[{type:"star",x:0,y:0,width:10,height:10}]}]){
    const draft={title:"D",slides:[{layout:"canvas",title:"A",...invalid}]};
    const original=structuredClone(draft);
    assert.ok(validateAgainstJsonSchema(schema,normalizePresentationDraft(draft)));
    assert.deepEqual(draft,original);
  }
});

test("review numbers restart within batches, retaining only bounded evidence for reported slides", async () => {
  const previews = [1,2,3].map(n => ({...delivered.files.previews[0],id:n,name:"draft-v1-"+n+".png"}));
  const evidence: string[] = [];
  const review = await inspectPreviews(previews, async id => id === 1 ? null :
    {contentType:"image/png",bytes:new Uint8Array(3*1024*1024)}, async files => {
    assert.deepEqual(files.map(file=>file.name),["preview-1.png"]);
    return JSON.stringify({issues:[{page:1,defect:"tiny",fix:"enlarge"}]});
  }, file => { assert.match(file.url,/^data:image\/png;base64,/); evidence.push(file.name); });
  assert.deepEqual(review.covered,[2,3]);
  assert.deepEqual(review.issues.map(issue=>issue.page),[2,3]);
  assert.deepEqual(evidence,["slide-2.png"]);
});

test("review checkpoint retains measured coverage and drops stale versions, links and impossible findings", () => {
  const review = {id,version:2,pptx:80,total:16,covered:[1,2,3,4,5,6,7],flagged:[4,7],repeated:true};
  const save = (value: any) => presentationCheckpoint({drafts:[[id,2,true]], inspected:[id+":2"], review:value})?.review;
  assert.deepEqual(save({...review,url:"https://example.test/private",notes:"ignored"}),review);
  for(const invalid of [{version:1},{flagged:[8]},{covered:[1,1]},{total:21},{id:"b".repeat(32)},{pptx:0}]) {
    assert.equal(save({...review,...invalid}),undefined);
  }
});

test("render polling stays available until completion, repeated confirmed reads yield to revision and the new version is verified", async t => {
  const { repo, runs } = turnFixture(t);
  const turn = (await repo.claimTurn(42,7,"制作高端建筑提案 PPT",[]))!;
  const slide = {layout:"cover",title:"Light"};
  const service = runs([
    JSON.stringify({style,frames:[{}]}),[call("create_presentation",{title:"Library",slides:[slide]})],
    [call("get_presentation",{id})],[call("get_presentation",{id})],
    JSON.stringify({issues:[{page:1,defect:"clipping",fix:"move title"}]}),
    [call("get_presentation",{id,version:1,waitMs:0})],
    [call("revise_presentation_slide",{id,slideIndex:0,expectedVersion:1,slide})],
    [call("get_presentation",{id,version:2})],JSON.stringify({issues:[]}),"修订版已交付。"
  ]);
  let reads=0, version=1;
  Object.assign(service,{attachments,presentations:{
    async create(){return {id,version,status:"queued"};},
    async action(_user:number,_id:string,action:string){
      if(action==="revise") return {id,version:++version,status:"queued"};
      return ++reads===1 ? {id,version,status:"rendering"} : {...delivered,version};
    }
  }});
  await service.executeTurn(42,7,turn,()=>{},false);
  assert.deepEqual([reads,version],[4,2]);
  const calls=(service as any).callModel.mock.calls;
  const offered=(i:number,name:string)=>calls[i].arguments[4].some((tool:any)=>tool.name===name);
  assert.ok(offered(3,"get_presentation") && offered(5,"get_presentation"));
  assert.ok(!offered(6,"get_presentation") && offered(6,"revise_presentation_slide"));
  assert.ok(offered(7,"get_presentation"));
  assert.equal((await repo.findOwnedConversation(42,7))?.status,"ready");
});

test("a verbatim last-slide copy keeps that page detailed without reducing whole-deck proofreading", async t=>{
  for (const [extra,expected] of [["",[81]],["，逐字检查全部内容",[]]] as const) {
    const {repo,runs}=turnFixture(t);
    const version=(await repo.claimTurn(42,7,"制作图书馆 PPT，把编号逐字放到最后一页"+extra,[]))!;
    const slide={title:"Library",layout:"cover",bullets:["Books"]};
    const service=runs([[call("create_presentation",{title:"Library",slides:[slide]})],
      [call("get_presentation",{id})],"已完成。"]);
    const first=delivered.files.previews[0]!;
    Object.assign(service,{attachments,presentations:{
      async create(){return {id,version:1,status:"queued"};},
      async action(){return {...delivered,files:{...delivered.files,previews:[first,{...first,id:82}]},
        visualReview:{changed:[],remaining:[]}};}
    }});
    await service.executeTurn(42,7,version,()=>{},false);
    const messages=(service as any).callModel.mock.calls.at(-1).arguments[1];
    assert.deepEqual(messages.find((m:any)=>m.compactPreviewIds)?.compactPreviewIds,expected);
  }
});

test("a repeat read keeps one preview set and a revision gets new visual evidence", async t => {
  const {repo,runs}=turnFixture(t);
  const version=(await repo.claimTurn(42,7,"制作图书馆 PPT",[]))!;
  const slide={title:"Library",layout:"cover",bullets:["Books"]};
  const read=()=>[call("get_presentation",{id})];
  const service=runs([
    [call("create_presentation",{title:"Library",slides:[slide]})],read(),read(),
    [call("revise_presentation_slide",{id,expectedVersion:1,slideIndex:0,slide:{...slide,title:"New"}})],
    read(),"已完成。"
  ]);
  let revision=1;
  Object.assign(service,{attachments,presentations:{
    async create(){return {id,version:1,status:"queued"};},
    async action(_user:number,_id:string,action:string){
      if(action==="revise")return {id,version:++revision,status:"queued"};
      const first=delivered.files.previews[0]!;
      return {...delivered,files:{...delivered.files,previews:[first,{...first,id:82}]},
        version:revision,visualReview:{changed:[],remaining:revision===1?[1]:[]}};
    }
  }});
  await service.executeTurn(42,7,version,()=>{},false);
  const messages=(service as any).callModel.mock.calls.at(-1).arguments[1];
  assert.equal(revision,2);
  const rendered=messages.filter((m:any)=>m.attachments?.some((f:any)=>f.id===81));
  assert.equal(rendered.length,2);
  assert.deepEqual(rendered.map((m:any)=>m.compactPreviewIds),[[82],[81,82]]);
  assert.match(rendered[0].content,/already completed for version 1\./);
  assert.match(rendered[1].content,/already completed for version 2\./);
  assert.equal(messages.filter((m:any)=>m.content.includes("same rendered pages")).length,1);
});

test("settled presentation shots checkpoint a decision before composition without replaying the paid batch", async t => {
  const { repo, runs } = turnFixture(t);
  const work = { userId:42, conversationId:7, runVersion:1, deepThinking:false, language:{} };
  await repo.claimTurn(42, 7, "制作高端图书馆设计提案 PPT。确认PPT生图4张，预计20积分", [], { dispatch:work });
  const service = runs([
    JSON.stringify({style, frames:[{purpose:"cover"}]}),
    [call("prepare_presentation_image",{prompt:"exterior"})], JSON.stringify(palette),
    ["inside","outside","detail"].map(prompt => call("prepare_presentation_image",{prompt})),
    [call("create_presentation",{title:"Library",slides:[{layout:"cover",title:"Library"}]})],
    [call("get_presentation",{id})], JSON.stringify({issues:[]}), "已检查预览。",
  ]);
  let generated = 0, created = 0, queued = 0;
  Object.assign(service, {
    images:{
      async generate() { return {ok:true, assetId:++generated, url:"https://example.test/cover.png"}; },
      async readPresentationArt() { return {contentType:"image/png",bytes:new Uint8Array([137,80,78,71])}; },
    },
    attachments, presentations:{
      async create() { created++; return {id,version:1,status:"queued"}; },
      async action() { return delivered; },
    },
  });
  const deliver = () => runAgentRunBatch({
    queue:"test", messages:[{body:work, ack(){}, retry(){assert.fail("unexpected retry");}}],
  },{runs:service,approvals:{} as any,async enqueue(){queued++;return true;}},{waitUntil(){}});
  await deliver();
  assert.deepEqual([generated,created,queued],[4,0,1]);
  const checkpoint = readToolBatch((await repo.loadToolBatch(42,7,1))!);
  assert.equal(checkpoint.decisionOnly,true);
  assert.deepEqual(checkpoint.actions,[]);
  assert.deepEqual(checkpoint.presentation?.palette,palette);
  await deliver();
  assert.deepEqual([generated,created,queued],[4,1,1]);
  assert.equal((await repo.findOwnedConversation(42,7))?.status,"ready");
});

for (const retry of ["继续","制作高端图书馆设计提案 PPT"]) test(retry+" reuses only confirmed previous-turn photography and extracts the owned cover palette", async t => {
  const {repo,runs} = turnFixture(t);
  const first = await repo.claimTurn(42,7,"制作高端图书馆设计提案 PPT",[]);
  const shot = {tool:"prepare_presentation_image", result:{ok:true, assetId:90, conversationId:7, runVersion:first, title:"Court"}};
  assert.equal(unfinishedPresentationArt([shot],8,first!),undefined);
  assert.equal(unfinishedPresentationArt([shot],7,first!+1),undefined);
  assert.equal(unfinishedPresentationArt([shot,{...shot,tool:"create_presentation"}],7,first!),undefined);
  assert.equal(unfinishedPresentationArt([{...shot,result:{...shot.result,ok:false}}],7,first!),undefined);
  await repo.appendEvent(7,first!,"tool_result",shot);
  if (retry !== "继续") await repo.appendEvent(7,first!,"tool_result",{
    tool:"create_presentation",result:{ok:false,conversationId:7,runVersion:first}
  });
  await repo.finishTurn(42,7,first!,"效果图已保存，演示文稿尚未生成。");
  const next = await repo.claimTurn(42,7,retry,[]);
  const service = runs([JSON.stringify(palette),
    [call("create_presentation",{title:"Library",slides:[{layout:"directed",title:"Library"}]})],
    [call("get_presentation",{id})], JSON.stringify({issues:[]}), "已检查预览。"]);
  let seen = 0;
  Object.assign(service,{
    images:{async generate(){ assert.fail("unexpected regeneration"); },async readPresentationArt(user:number,asset:number){
      assert.deepEqual([user,asset],[42,90]); return {contentType:"image/png",bytes:new Uint8Array([137,80,78,71])};
    }},
    attachments, presentations:{async create(_u:number,_c:number,_key:string,deck:any){
      assert.deepEqual(deck.palette,palette); seen++; return {id,version:1,status:"queued"};
    },async action(){return delivered;}},
  });
  await service.executeTurn(42,7,next!,()=>{},false);
  assert.equal(seen,1);
  assert.equal((await repo.findOwnedConversation(42,7))?.status,"ready");
});

test("continue checks an interrupted preview read for the same owner's confirmed revision and never replays the write", async t => {
  const {repo,runs} = turnFixture(t);
  const version = (await repo.claimTurn(42,7,"制作图书馆 PPT",[]))!;
  const key = {conversationId:7,runVersion:version};
  for(const [name,status] of [["revise_presentation_slide","SUCCEEDED"],["get_presentation","UNKNOWN"]] as const){
    const invocationId=crypto.randomUUID();
    assert.ok(await repo.startToolInvocation({...key,invocationId,toolName:name,argumentsJson:JSON.stringify({id,version:2})}));
    await repo.finishToolInvocation({...key,invocationId,status,resultJson:status==="SUCCEEDED"?JSON.stringify({id,conversationId:7,version:2,status:"queued"}):null});
  }
  await repo.failTurn(42,7,version,"interrupted");
  const next=(await repo.claimTurn(42,7,"继续",[]))!;
  assert.equal(await repo.interruptedPresentationRead(3,7,next),undefined);
  assert.equal(await repo.interruptedPresentationRead(42,7,next+1),undefined);
  assert.deepEqual(await repo.interruptedPresentationRead(42,7,next),{id,version:2});
  const service = runs([JSON.stringify({issues:[]}),"已检查修订版。"]);
  const calls:string[]=[];
  Object.assign(service,{attachments,presentations:{
    async create(){assert.fail("unexpected write");},
    async action(owner:number,draft:string,action:string,input:any){
      assert.deepEqual([owner,draft,action,input.version],[42,id,"get",2]);
      calls.push(action);return {...delivered,version:2};
    },
  }});
  await service.executeTurn(42,7,next,()=>{},false);
  assert.deepEqual(calls,["get"]);
  assert.equal((await repo.findOwnedConversation(42,7))?.status,"ready");
  assert.equal((service as any).callModel.mock.calls[0].arguments[1][1].attachments.length,1);
});

test("presentation state is optional, bounded and strips source links, image data and arbitrary fields", () => {
  const legacy = { schema:1, actions:[], callsExecuted:0, mutationRevision:0, signatures:[] };
  assert.deepEqual(readToolBatch(JSON.stringify(legacy)), legacy);
  for (const unsafe of ["https://example.test/?sig=secret", "data:image/png;base64,AAAA", "x".repeat(351)]) {
    const presentation = {
      style:unsafe, firstAsset:-1, files:[unsafe], palette:{...palette, url:unsafe},
      drafts:[[id,2,true], [unsafe,1,true], ["b".repeat(32),-1,true]], inspected:[id + ":1", id + ":3", unsafe],
    };
    const clean = { palette, drafts:[[id,2,true]], inspected:[id + ":1"] };
    assert.deepEqual(presentationCheckpoint(presentation as any), clean);
    assert.deepEqual(readToolBatch(JSON.stringify({...legacy, presentation})).presentation, clean);
  }
  assert.equal(presentationCheckpoint({ drafts:[], inspected:[], palette:{ ...palette, accent:"url()" } }), undefined);
});

test("queue handoff keeps the cover, palette and ownership of the pending preview without repeating generation", async t => {
  const { repo, runs } = turnFixture(t);
  const work = { userId:42, conversationId:7, runVersion:1, deepThinking:false, language:{} };
  await repo.claimTurn(42, 7, "制作高端图书馆设计提案 PPT。确认PPT生图1张，预计5积分", [], { dispatch:work });
  const steps = Array.from({ length:12 }, (_, i) => [call("report_presentation_progress", { message:"整理资料 " + i })]);
  const service = runs([
    JSON.stringify({ style, frames:[{purpose:"cover"}] }),
    [call("prepare_presentation_image", { prompt:"library" })],
    JSON.stringify(palette),
    [call("create_presentation", { title:"Library", slides:[{ layout:"cover", title:"Library" }] })],
    ...steps,
    [call("get_presentation", { id })],
    JSON.stringify({ issues:[] }),
    "已检查预览。",
  ]);
  const pic = { contentType:"image/png", bytes:new Uint8Array([137,80,78,71,13,10,26,10]) };
  let generated = 0, created = 0, inspected = 0;
  Object.assign(service, {
    images:{
      async generate() { generated++; return { ok:true, assetId:71, url:"https://example.test/cover.png" }; },
      async readPresentationArt() { return pic; },
    },
    attachments:{
      async readOwned(owner:number, file:number) {
        assert.equal(owner, 42);
        assert.equal(file, 81);
        inspected++;
        return pic;
      },
    },
    presentations:{
      async create() { created++; return { id, version:1, status:"queued" }; },
      async action() { return { id, version:1, status:"completed", files:{
        pptx:{id:80, url:"https://example.test/deck.pptx"},
        previews:[{ id:81, contentType:pic.contentType, size:pic.bytes.length, url:"https://example.test/page.png" }],
      } }; },
    },
  });
  let queued = 0;
  const deliver = () => runAgentRunBatch({
    queue:"test", messages:[{ body:work, ack(){}, retry(){ assert.fail("unexpected retry"); } }],
  }, { runs:service, approvals:{} as any, async enqueue(){ queued++; return true; } }, { waitUntil(){} });
  await deliver();
  assert.equal(queued, 1);
  const checkpoint = readToolBatch((await repo.loadToolBatch(42, 7, 1))!);
  assert.deepEqual(checkpoint.presentation, { style, attempts:1, firstAsset:71, palette, drafts:[[id,1,true]], inspected:[] });
  assert.equal(inspected, 0);
  await deliver();
  assert.equal((await repo.findOwnedConversation(42, 7))?.status, "ready");
  assert.deepEqual([generated, created, inspected], [1, 1, 1]);
  const messages = (service as any).callModel.mock.calls.at(-1).arguments[1];
  assert.ok(messages.some((m:{content:string}) => m.content.includes(style) && m.content.includes(palette.accent)));
});

test("extended render polling stays in one segment without repeating full deck JSON, while UI events keep full deck and recovery directives avoid system role on Responses", async t => {
  const { repo, runs } = turnFixture(t);
  const work = { userId:42, conversationId:7, runVersion:1, deepThinking:false, language:{} };
  await repo.claimTurn(42, 7, "制作高端图书馆设计提案 PPT。确认PPT生图4张，预计20积分", [], { dispatch:work });
  const heavySlide = {
    layout:"canvas",
    title:"空间秩序",
    elements:[{ type:"text", text:"古籍与木构空间".repeat(200), x:60, y:100, width:800, height:200, fontSize:28 }],
  };
  const fullDeck = { title:"Library", theme:"paper", slides:[heavySlide] };
  const service = runs([
    JSON.stringify({ style, frames:[{ purpose:"cover" }] }),
    [call("prepare_presentation_image", { prompt:"exterior" })],
    JSON.stringify(palette),
    ["inside","courtyard","detail"].map(prompt => call("prepare_presentation_image", { prompt })),
    [call("create_presentation", fullDeck)],
    [call("get_presentation", { id })],
    [call("get_presentation", { id })],
    [call("get_presentation", { id })],
    [call("get_presentation", { id })],
    [call("get_presentation", { id })],
    JSON.stringify({ issues:[] }),
    "已完成全部渲染与预览核验。",
  ]);
  let generated = 0, polls = 0, queued = 0;
  Object.assign(service, {
    images:{
      async generate() { return { ok:true, assetId:++generated, url:"https://example.test/cover.png" }; },
      async readPresentationArt() { return { contentType:"image/png", bytes:new Uint8Array([137,80,78,71]) }; },
    },
    attachments,
    presentations:{
      async create() { return { id, version:1, conversationId:7, status:"queued", deck:fullDeck }; },
      async action() {
        polls++;
        return polls < 5
          ? { id, version:1, conversationId:7, status:"rendering", deck:fullDeck }
          : { ...delivered, conversationId:7, deck:fullDeck };
      },
    },
  });
  const deliver = () => runAgentRunBatch({
    queue:"test", messages:[{ body:work, ack(){}, retry(){ assert.fail("unexpected retry"); } }],
  }, { runs:service, approvals:{} as any, async enqueue(){ queued++; return true; } }, { waitUntil(){} });

  await deliver();
  assert.equal(queued, 1);
  await deliver();
  assert.equal(queued, 1);
  assert.equal(polls, 5);
  assert.equal((await repo.findOwnedConversation(42, 7))?.status, "ready");

  const modelCalls = (service as any).callModel.mock.calls;
  const recoveryFirstMessages = modelCalls[4].arguments[1] as Array<{ role:string; content:string }>;
  assert.equal(recoveryFirstMessages.filter(m => m.role === "system").length, 1);
  assert.ok(recoveryFirstMessages.some(m => m.role === "developer" && m.content.includes("Resume from the verified receipts above")));

  const finalMessages = modelCalls.at(-1).arguments[1] as Array<{ role:string; content:string; toolCalls?:unknown[] }>;
  const presentationToolOutputs = finalMessages.filter(m =>
    (m.role === "tool" || (m.role === "user" && m.content.startsWith("The following requested tools have already executed.")))
    && m.content.includes(id),
  );
  assert.equal(presentationToolOutputs.length, 6);
  for (const activeOutput of presentationToolOutputs.slice(0, 5)) {
    assert.ok(!activeOutput.content.includes("古籍与木构空间".repeat(50)));
  }
  assert.ok(presentationToolOutputs[5]!.content.includes("古籍与木构空间".repeat(50)));

  const uiEvents = await repo.listEventsAfter(7, 1, 0);
  const completedUiEvent = uiEvents.filter(e => e.eventType === "tool_result")
    .map(e => JSON.parse(e.dataContent))
    .find(e => e.tool === "get_presentation" && e.result?.status === "completed");
  assert.equal(completedUiEvent?.result?.deck?.slides?.[0]?.title, "空间秩序");
});

test("JSON-only presentation completion delivers cleanly without PNG previews or false visual-review warnings", async t => {
  const { repo, runs } = turnFixture(t);
  const turn = (await repo.claimTurn(42, 7, "制作高端智能体提案 PPT", []))!;
  const jsonDelivered = {
    id, version: 1, currentVersion: 1, status: "completed",
    deck: { title: "提案", language: "zh-CN", theme: "paper", slides: [{ layout: "canvas", title: "架构", elements: [{ type: "text", text: "核心结论", x: 60, y: 60, width: 600, height: 80, fontSize: 44, color: "#192C35" }] }] },
    files: { pptx: { id: 80, name: `presentation-${id}-v1.pptx`, contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", size: 1024, url: "https://example.test/deck.pptx" }, source: { id: 81, url: "https://example.test/deck.json" }, previews: [] },
    visualReview: { changed: [], remaining: [] },
  };
  const service = runs([
    JSON.stringify({ style, frames: [{}] }),
    [call("create_presentation", { title: "提案", slides: [{ layout: "hero", title: "架构" }] })],
    [call("get_presentation", { id })],
    "已交付 JSON 画布与可编辑 PPTX。",
  ]);
  Object.assign(service, {
    presentations: {
      async create() { return { id, version: 1, status: "queued" }; },
      async action() { return jsonDelivered; },
    },
  });
  await service.executeTurn(42, 7, turn, () => {}, "high");
  assert.equal((await repo.findOwnedConversation(42, 7))?.status, "ready");
  const modelCalls = (service as any).callModel.mock.calls;
  const lastMessages = modelCalls.at(-1).arguments[1] as Array<{ role: string; content: string }>;
  assert.equal(lastMessages.some(m => m.content.includes("has not been visually reviewed")), false);
  assert.ok(lastMessages.some(m => m.role === "tool" && m.content.includes("核心结论")));
});

test("a ten-page draft with off-canvas decorations reaches creation once, then verifies delivery", async t => {
  const { repo, runs } = turnFixture(t);
  const turn = (await repo.claimTurn(42, 7, "制作 10 页中文 PPT", []))!;
  const title = { type: "text", x: 80, y: 300, width: 900, height: 110, text: "AI 应用趋势", fontSize: 66, color: "#FFFFFF" };
  const draft = { title: "AI 应用趋势", slides: Array.from({ length: 10 }, (_, index) => ({
    title: "趋势 " + (index + 1), layout: "canvas", background: "#12122B",
    elements: index === 0 ? [
      { type: "ellipse", x: 990, y: -100, width: 460, height: 460, fill: "#8B5CF6", opacity: 0.2 },
      { type: "text", x: -24, y: 0, width: 1200, height: 250, text: "2026", opacity: 0.1, fontSize: 230 },
      title,
    ] : [
      { type: "shape", shape: "rect", x: 70, y: 255, width: 1220, height: 280, radius: 10, stroke: "#8B5CF6" },
      { type: "line", x: 80, y: 450, width: 920, height: 0 },
      { ...title, text: "趋势 " + (index + 1) },
    ],
  })) };
  const original = structuredClone(draft);
  const normalized = normalizePresentationDraft(draft);
  assert.deepEqual(normalizePresentationDraft(normalized), normalized);
  assert.deepEqual(draft, original);
  assert.throws(() => parsePresentationDeck(original));
  const service = runs([[call("create_presentation", draft)], [call("get_presentation", { id })], "已交付。"]);
  const created: any[] = [];
  let reads = 0;
  Object.assign(service, { presentations: {
    async create(_u: number, _c: number, _key: string, deck: any) {
      created.push(deck);
      return { id, version: 1, status: "queued" };
    },
    async action() { reads++; return delivered; },
  } });
  await service.executeTurn(42, 7, turn, () => {}, "low");
  assert.equal(created.length, 1);
  assert.equal(reads, 1);
  const slides = created[0].slides;
  assert.equal(slides.length, 10);
  const [ellipse, year, heading] = slides[0].elements;
  assert.equal(ellipse.width, ellipse.height);
  assert.equal(ellipse.shape, "ellipse");
  assert.equal(year.text, "2026");
  assert.equal(year.fontSize, 160);
  assert.deepEqual(heading, title);
  for (const [page,slide] of draft.slides.entries()) for (const [index,originalBox] of slide.elements.entries()) {
    const box = slides[page].elements[index];
    assert.deepEqual([box.x,box.y,box.width,box.height],
      [originalBox.x,originalBox.y,originalBox.width,originalBox.height || 1]);
  }
});

test("invalid or invisible content is not silently moved or removed, and bounds errors identify the offending page", () => {
  const shape = { type: "shape", shape: "rect", x: -10, y: 40, width: 50, height: 10 };
  const badText = { type: "text", text: "原文", x: 1200, y: 10, width: 200, height: 80 };
  const draft = { title: "Deck", slides: [
    { layout: "canvas", title: "Data", chart: { points: [] }, elements: [shape] },
    { layout: "canvas", title: "Content", elements: [badText, { ...shape, x: 1400 }, { ...shape, width: -1 }] },
  ] };
  assert.deepEqual(normalizePresentationDraft(draft), draft);
  assert.throws(() => parsePresentationDeck({ title: "Deck", slides: [
    { title: "Cover", layout: "cover" }, draft.slides[1],
  ] }), /第 2 页.*元素 2.*1280.*720/);
  assert.throws(() => parsePresentationDeck({title:"D",slides:[{title:"A",layout:"canvas",elements:[{...shape,width:-1}]}]}));
});

test("a 20px text bleed on slide seven is advisory and keeps all authored positions", () => {
  const elements = [
    {type:"image",assetId:1,x:-30,y:0,width:1330,height:720},
    {type:"svg",svg:"<svg/>",x:1100,y:630,width:200,height:200},
    {type:"text",text:"2027",x:1100,y:0,width:200,height:80},
  ];
  const draft={title:"D",slides:Array.from({length:10},(_,i)=>({layout:"canvas",title:String(i),elements:i===6?elements:elements.slice(0,2)}))};
  const schema=PRESENTATION_TOOLS.find(t=>t.name==="create_presentation")!.parameters;
  assert.ok(!validateAgainstJsonSchema(schema,normalizePresentationDraft(draft)));
  const deck=parsePresentationDeck(draft);
  assert.deepEqual(deck.slides[6].elements,elements);
  assert.match(designReview(deck).join(" "),/第7页.*裁切/);
});

test("subtle hairlines do not require a new revision, while bright strokes remain visible to review",()=>{
  const line={type:"shape",shape:"line",x:40,y:150,width:1152,height:1,strokeWidth:1,stroke:"#45615E"};
  const review=(stroke:string)=>paletteReview(parsePresentationDeck({title:"D",palette,slides:[{title:"A",layout:"canvas",elements:[{...line,stroke}]}]}));
  assert.deepEqual(review("#45615E"),[]);
  assert.match(review("#FF3344").join(" "),/#FF3344/);
});

test("persisting a projected PPT receipt retains file readiness without URLs",()=>{
  for(const includeDeck of [true,false]){
    const projected=projectPresentationObservation("get_presentation",delivered,{includeDeck});
    const saved=compactPresentationResult(projected) as any;
    assert.deepEqual(saved.files,{pptxReady:true,previewCount:1});
    assert.doesNotMatch(JSON.stringify(saved),/https:/);
  }
});

for(const phase of ["get_presentation","before_progress","after_progress"]){
  test("a replacement lease finishes only the interrupted PPT step: "+phase,async t=>{
    const {db,repo,runs}=turnFixture(t);
    const version=(await repo.claimTurn(42,7,"制作战略 PPT",[]))!;
    const key={conversationId:7,runVersion:version};
    await repo.claimRunLease(42,7,version,"old");
    const old=repo.withLease("old");
    await old.startToolInvocation({...key,invocationId:"saved",toolName:"create_presentation",argumentsJson:"{}"});
    await old.finishToolInvocation({...key,invocationId:"saved",status:"SUCCEEDED",resultJson:JSON.stringify({id,version:1,conversationId:7})});
    const read=phase==="get_presentation";
    const toolName=read?phase:"report_presentation_progress";
    const args=read?{id,version:1}:{message:"核对中"};
    const action={invocationId:"pending",call:call(toolName,args),readOnly:read};
    await old.saveToolBatch(42,7,version,JSON.stringify({schema:1,actions:[action],signatures:[],callsExecuted:2,mutationRevision:1,
      deepThinking:false,language:{locale:"zh"},presentation:{drafts:[[id,1,read]],inspected:[]}}));
    const intent={...key,invocationId:"pending",toolName,argumentsJson:JSON.stringify(args)};
    await old.startToolInvocation(intent);
    if(phase==="after_progress")await old.appendEvent(7,version,"presentation_progress",{invocationId:"pending",...args});
    db.raw.exec("UPDATE agent_conversation SET run_lease_at='2020-01-01T00:00:00.000Z', updated_at='2020-01-01T00:00:00.000Z'");
    assert.ok(await repo.claimRunLease(42,7,version,"new"));
    assert.equal(await old.startToolInvocation({...intent,resumePresentation:true}),false);
    assert.equal(await repo.withLease("new").startToolInvocation({...intent,argumentsJson:"{}",resumePresentation:true}),false);
    const service=runs(["已保存。"]);
    const calls:string[]=[];
    Object.assign(service,{presentations:{async create(){assert.fail("duplicate create");},
      async action(_owner:number,_id:string,op:string){calls.push(op);return delivered;}}});
    const result=await service.executeTurn(42,7,version,()=>{},false,undefined,{},undefined,undefined,"new");
    assert.equal(result.ok,true);
    assert.deepEqual(calls,read?["get"]:[]);
    assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM agent_event WHERE event_type='presentation_progress'").get()?.n,read?0:1);
    assert.deepEqual(db.raw.prepare("SELECT status FROM agent_tool_invocation ORDER BY id").all().map(r=>r.status),["SUCCEEDED","SUCCEEDED"]);
  });
}

test("continue after an interrupted progress notification uses only the latest matching confirmed revision",async t=>{
  for(const wrongDeck of [false,true]){
    const {repo}=turnFixture(t);
    const version=(await repo.claimTurn(42,7,"PPT",[]))!;
    for(const name of ["revise_presentation_slide","get_presentation","report_presentation_progress"]){
      const key={conversationId:7,runVersion:version,invocationId:crypto.randomUUID()};
      const args=name==="get_presentation"?{id:wrongDeck?"b".repeat(32):id,version:7}:{message:"checking"};
      await repo.startToolInvocation({...key,toolName:name,argumentsJson:JSON.stringify(args)});
      await repo.finishToolInvocation({...key,status:name==="report_presentation_progress"?"UNKNOWN":"SUCCEEDED",
        resultJson:JSON.stringify({id,conversationId:7,version:7})});
    }
    await repo.failTurn(42,7,version,"interrupted");
    const next=(await repo.claimTurn(42,7,"继续",[]))!;
    assert.deepEqual(await repo.interruptedPresentationRead(42,7,next),wrongDeck?undefined:{id,version:7});
  }
});

test("multi-step PPT planning does not leak a pause summary or abort on repeated progress/plan calls", async t => {
  const { repo, runs } = turnFixture(t);
  const turn = (await repo.claimTurn(42, 7, "帮我先列计划再做一份 12 页的「2026 客户成功部年度复盘」PPT，芥末黄 #F6D55C 底", []))!;
  const planArgs = {
    items: [
      { title: "确定12页叙事", status: "DONE" },
      { title: "制作可编辑年度复盘PPT", status: "IN_PROGRESS" },
      { title: "检查渲染结果与页面预览", status: "PENDING" },
    ],
  };
  const progressArgs = { message: "正在制作12页可编辑稿。" };
  const draft = {
    title: "2026 客户成功部年度复盘",
    language: "zh-CN",
    theme: "paper",
    palette: { background: "#F6D55C", foreground: "#000000", muted: "#222222", accent: "#000000", surface: "#F2CD45" },
    slides: Array.from({ length: 12 }, (_, idx) => ({
      title: `年度结论 ${idx + 1}`,
      layout: "canvas",
      background: "#F6D55C",
      elements: [
        { type: "shape", shape: "rect", x: 72, y: 180, width: 1136, height: 8, fill: "#000000" },
        { type: "text", x: 72, y: 80, width: 1136, height: 88, text: `年度结论 ${idx + 1}`, fontSize: 64, bold: true, color: "#000000" },
      ],
    })),
  };

  const seenCalls: Array<{ messages: unknown }> = [];
  const service = runs([]);
  const script: Array<string | ReturnType<typeof call>[]> = [
    "{}",
    [call("plan_tasks", planArgs), call("report_presentation_progress", progressArgs)],
    [call("report_presentation_progress", progressArgs), call("plan_tasks", planArgs)],
    [call("create_presentation", draft)],
    [call("get_presentation", { id })],
    [call("plan_tasks", {
      items: planArgs.items.map(item => ({ ...item, status: "DONE" })),
    })],
    "12 页年度复盘 PPT 已完成交付。",
  ];
  let stepIdx = 0;
  t.mock.method(service as any, "callModel", async (_endpoints: unknown, messages: unknown, delta: (s: string) => Promise<void>) => {
    seenCalls.push({ messages: structuredClone(messages) });
    const item = script[stepIdx++];
    if (!item) throw new Error(`Unexpected model call #${stepIdx}`);
    if (typeof item === "string") await delta(item);
    return { model: "local", thought: "", toolCalls: Array.isArray(item) ? item : [],
      usage: { inputTokens: stepIdx * 100, outputTokens: 10, cachedTokens: 0 } };
  });

  const created: any[] = [];
  let reads = 0;
  Object.assign(service, {
    plans: {
      async replace(_u: number, _c: number, _v: number, args: any) {
        const unfinished = args.items.filter((item: any) => item.status !== "DONE").length;
        return {
          eventId: 10,
          result: { items: args.items, unfinished },
        };
      },
    },
    presentations: {
      async create(_u: number, _c: number, _key: string, deck: any) {
        created.push(deck);
        return { id, version: 1, status: "queued" };
      },
      async action() {
        reads++;
        return delivered;
      },
    },
  });

  const events: Array<{ eventType: string; data: unknown }> = [];
  const res = await service.executeTurn(42, 7, turn, (_id: number, eventType: string, data: unknown) => {
    events.push({ eventType, data });
  }, "medium");
  assert.deepEqual(res, { ok: true });
  assert.equal(created.length, 1, "Repeated progress/plan calls must not abort PPT creation");
  assert.equal(reads, 1);
  const continuationText = JSON.stringify(seenCalls[2]?.messages ?? "");
  assert.ok(!continuationText.includes("你可以继续让我执行下一步"), "Deferred plan_tasks must not inject pause prompt into continuation context");
  assert.ok(!continuationText.includes("You can ask me to continue with the next step"));
  assert.ok(!events.some(e => typeof e.data === "string" && e.data.includes("其余步骤尚未确认完成")));
});

test("a strategy deck can edit a saved photo and embed hand-authored SVG after queue handoff", async t => {
  const {repo,runs}=turnFixture(t);
  const work={userId:42,conversationId:7,runVersion:1,deepThinking:false,language:{}};
  await repo.claimTurn(42,7,"制作战略规划 PPT。确认PPT生图3张，预计15积分",[],{dispatch:work});
  const svg="<svg viewBox='0 0 400 300'><path d='M10 270L220 130L370 130' stroke='#7FD6C2' fill='none'/></svg>";
  const draft={title:"战略规划",slides:[{title:"决策路径",layout:"canvas",elements:[
    {type:"image",assetId:92,x:640,y:0,width:640,height:720},
    {type:"svg",svg,x:80,y:220,width:400,height:300},
    {type:"text",text:"先试点再推广",x:80,y:60,width:490,height:90,fontSize:48},
  ]}]};
  const service=runs([JSON.stringify({style,frames:[{visual:"SVG"}]}),
    [81,82,83].map(sourceAssetId=>call("prepare_presentation_image",{sourceAssetId,prompt:"extend the sky"})),JSON.stringify(palette),
    [call("create_presentation",draft)],[call("get_presentation",{id})],JSON.stringify({issues:[]}),"完成。"]);
  let edits=0,creates=0;
  Object.assign(service,{images:{
    async edit(u:number,c:number,v:number,input:any){assert.deepEqual([u,c,v],[42,7,1]);edits++;return {ok:true,assetId:input.imageAssetId + 11,url:"https://example.test/edit.png"};},
    async readPresentationArt(){return {contentType:"image/png",bytes:new Uint8Array([137,80,78,71])};},
  },attachments,presentations:{
    async create(_u:number,_c:number,_k:string,deck:any){assert.deepEqual(deck.slides[0].elements,draft.slides[0].elements); creates++;return {id,version:1,status:"queued"};},
    async action(){return delivered;},
  }});
  const deliver=()=>runAgentRunBatch({queue:"test",messages:[{body:work,ack(){},retry(){assert.fail("unexpected retry");}}]},
    {runs:service,approvals:{} as any,async enqueue(){return true;}},{waitUntil(){}});
  await deliver();
  assert.deepEqual([edits,creates],[3,0]);
  assert.equal(readToolBatch((await repo.loadToolBatch(42,7,1))!).presentation?.attempts,3);
  await deliver();
  assert.deepEqual([edits,creates],[3,1]);
  assert.equal((await repo.findOwnedConversation(42,7))?.status,"ready");
});
