import test from "node:test";
import assert from "node:assert/strict";
import { call, turnFixture } from "./support/turn-fixture.js";
import { inspectReviewPages } from "../src/services/agent-presentation-art.js";

const id = "a".repeat(32);
const jpeg = new Uint8Array([255, 216, 255, 224, 1, 255, 217]);
const slide = { title:"At 7 pm", layout:"hero" };
const deck = { title:"Library", slides:[slide] };
const finished = (version: number) => ({
  id, version, conversationId:7, currentVersion:version, status:"completed",
  deck:{...deck, slides:[{title:"At 7 pm",layout:"canvas",elements:[]}]},
  files:{pptx:{id:version + 80,url:"https://example.test/deck.pptx"},source:{id:90},previews:[]},
  visualReview:{changed:[],remaining:[]},
});
const create = () => [call("create_presentation",deck)];
const read = () => [call("get_presentation",{id})];

test("a later turn reviews the saved chart revision with its data, without reviewing a read-only lookup",async t=>{
  const {repo,runs} = turnFixture(t);
  const turn = (await repo.claimTurn(42,7,"把上次图书馆 PPT 的图表改成点图",[]))!;
  const chart={caption:"示例数据",unit:"人",points:[{label:"19:00",value:94},{label:"19:30",value:42}]};
  const revision={layout:"directed",title:"回落",chart:{...chart,display:"dot",emphasis:["19:30"]}};
  const service=runs([read(),[call("revise_presentation_slide",{id,expectedVersion:1,slideIndex:0,slide:revision})],
    read(),JSON.stringify({issues:[]}),"已复查修订稿。"]);
  let version=1;
  const reviewed:number[]=[];
  Object.assign(service,{presentations:{
    async action(_u:number,_id:string,action:string) {
      if(action==="revise")return {...finished(++version),status:"queued"};
      return {...finished(version),deck:{...deck,slides:[{title:"回落",layout:"canvas",chart,notes:"private-notes",elements:[]}]}};
    },
    async reviewPages(_u:number,_c:number,_id:string,v:number){reviewed.push(v);return [jpeg];},
  }});
  await service.executeTurn(42,7,turn,()=>{},false);
  assert.deepEqual(reviewed,[2]);
  const request=(service as any).callModel.mock.calls[3].arguments[1][1];
  assert.deepEqual(JSON.parse(request.content).charts,[{page:1,...chart}]);
  assert.doesNotMatch(request.content,/private-notes/);
  assert.equal((await repo.findOwnedConversation(42,7))?.status,"ready");
});

test("ordinary JSON-only production drafts get an independent image review, revision and version-pinned recheck", async t => {
  const {repo,runs,bills} = turnFixture(t);
  const turn = (await repo.claimTurn(42,7,"制作图书馆 PPT",[]))!;
  const service = runs([create(),read(),
    JSON.stringify({issues:[{page:1,defect:"Label hidden",fix:"move the label"}]}),
    [call("revise_presentation_slide",{id,expectedVersion:1,slideIndex:0,slide})],
    read(),JSON.stringify({issues:[]}),read(),"已修订并复核。"]);
  let version = 1;
  const reviewed:number[] = [];
  Object.assign(service,{presentations:{
    async create(){return {id,version,status:"queued"};},
    async action(_owner:number,_draft:string,action:string){
      return action==="revise" ? {id,version:++version,status:"queued"} : finished(version);
    },
    async reviewPages(owner:number,conversation:number,draft:string,v:number,signal:AbortSignal){
      assert.deepEqual([owner,conversation,draft,v,signal.aborted],[42,7,id,version,false]);
      reviewed.push(v);
      return [jpeg];
    },
  }});
  await service.executeTurn(42,7,turn,()=>{},false);
  assert.deepEqual(reviewed,[1,2]);
  assert.equal((await repo.findOwnedConversation(42,7))?.status,"ready");
  const calls = (service as any).callModel.mock.calls;
  for (const i of [2,5]) {
    const review = calls[i].arguments;
    assert.deepEqual(review[4],[]);
    assert.match(review[1][1].attachments[0].url,/^data:image\/jpeg;base64,/);
    assert.ok(review[1][1].attachments[0].id < 0);
  }
  assert.equal(bills.filter(k=>k.includes("presentation-visual-review")).length,2);
  assert.ok(calls[3].arguments[1].some((m:any)=>m.content.includes("move the label") && m.content.includes("slide-1.jpg")));
  const events = await repo.listEventsAfter(7,1,0);
  const receipts = events.filter(e=>e.eventType==="tool_result").map(e=>JSON.parse(e.dataContent));
  assert.deepEqual(receipts.filter(e=>e.inspection).map(e=>e.inspection),[
    {covered:[1],total:1,findings:1},{covered:[1],total:1,findings:0},
  ]);
  assert.doesNotMatch(JSON.stringify(events),/data:image|move the label|\/9j\//);
});

for (const failure of ["render","invalid response","disabled"] as const) {
  test("visual review " + failure + " preserves the existing PPTX without claiming coverage", async t=>{
    const {repo,runs} = turnFixture(t);
    const turn = (await repo.claimTurn(42,7,"制作图书馆 PPT",[]))!;
    const service = runs([create(),read(),...(failure==="invalid response"?["{invalid"]:[]),"已交付文件。"]);
    let loads=0;
    if(failure==="disabled") (service as any).policy.visualReview=false;
    Object.assign(service,{presentations:{
      async create(){return {id,version:1,status:"queued"};},
      async action(){return finished(1);},
      async reviewPages(){loads++;if(failure==="render")throw new Error("private transport text");return [jpeg];},
    }});
    await service.executeTurn(42,7,turn,()=>{},false);
    assert.equal(loads,failure==="disabled"?0:1);
    assert.equal((await repo.findOwnedConversation(42,7))?.status,"ready");
    const event=(await repo.listEventsAfter(7,1,0)).filter(e=>e.eventType==="tool_result")
      .map(e=>JSON.parse(e.dataContent)).find(e=>e.tool==="get_presentation");
    assert.equal(event.result.files.pptx.id,81);
    assert.deepEqual(event.inspection,failure==="disabled"?undefined:{covered:[],total:1,findings:0});
    const messages=(service as any).callModel.mock.calls.at(-1).arguments[1];
    if(failure!=="disabled")assert.ok(messages.some((m:any)=>m.content.includes("coverage: 0 of 1")));
    assert.doesNotMatch(JSON.stringify(messages),/private transport text/);
  });
}

test("twenty review pages are bounded and addressed in original order, failed batches cannot claim clean pages",async()=>{
  const batches:number[]=[];
  const signal = new AbortController().signal;
  const pages = Array.from({length:20},()=>jpeg);
  const result = await inspectReviewPages(async()=>pages,20,signal,async (files,indices)=>{
    assert.deepEqual(indices,files.map((_,i)=>batches.length*8+i+1));
    batches.push(files.length);
    return batches.length===3 ? "invalid" : JSON.stringify({issues:[{page:2,defect:"Crop",fix:"Move"}]});
  },undefined);
  assert.deepEqual(batches,[8,8,4]);
  assert.deepEqual(result.covered,Array.from({length:16},(_,i)=>i+1));
  assert.deepEqual(result.issues.map(i=>i.page),[2,10]);
  assert.deepEqual(await inspectReviewPages(async()=>pages,19,signal,async()=>assert.fail(),undefined),{covered:[],issues:[]});
  const abort = new AbortController();
  await assert.rejects(inspectReviewPages(async()=>{abort.abort();throw new Error();},1,abort.signal,async()=>assert.fail(),undefined),{name:"AbortError"});
});
