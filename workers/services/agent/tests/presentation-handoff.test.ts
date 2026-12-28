import test from "node:test";
import assert from "node:assert/strict";
import { runAgentRunBatch } from "../src/agent-run-queue.js";
import { presentationCheckpoint, readToolBatch } from "../src/services/agent-tool-batch.js";
import { call, turnFixture } from "./support/turn-fixture.js";
import { inspectPreviews, unfinishedPresentationArt } from "../src/services/agent-presentation-art.js";
import { normalizePresentationDraft } from "../src/services/agent-presentation-preparation.js";
import { validateAgainstJsonSchema } from "../src/services/agent-json-schema.js";
import { PRESENTATION_TOOLS } from "../src/services/agent-presentation-tool-adapters.js";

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
