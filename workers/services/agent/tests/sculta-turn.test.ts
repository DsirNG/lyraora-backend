import assert from "node:assert/strict";
import { MeshReview, requestsDetailedModel } from "../src/services/detailed-model.js";
import { AgentToolRouter } from "../src/services/agent-tool-router.js";
import test from "node:test";
import {call,turnFixture} from "./support/turn-fixture.js";

test("model edits retain prior versions and are scoped to the owner",async t=>{
  const {runs,repo,db}=turnFixture(t);
  for (const width of [80,100]) {
    const model={name:"蓝色底板",color:[0.05,0.32,0.88],parts:[
      {shape:"box",size:[width,60,6],at:[0,0,3],op:"add"},
      {shape:"cyl",size:[5,8],at:[0,0,3],op:"cut"},
    ]};
    const service=runs([[call("generate_3d_model",model),call("generate_3d_model",{...model,name:"另一标题"})]]);
    Object.assign(service,{sculta:{fetch:async (request:Request)=>{
      assert.deepEqual((await request.json() as any).parts,model.parts);
      return new Response("glTF");
    }}});
    const turn=await service.claimTurn(42,7,width===80?"请用 Sculta 生成一个蓝色三维底板，长 80、宽 60、厚 6 毫米，中心开一个直径 10 毫米的贯穿圆孔。提供可旋转的三维预览和 GLB、STL 下载。":"改为 100 mm",[]);
    const result=await service.executeTurn(42,7,turn,()=>{});
    assert.equal(result.ok,true,JSON.stringify([result,db.raw.prepare("SELECT * FROM agent_tool_invocation").all()]));
    assert.deepEqual(JSON.parse((await repo.latestModel(42,7))!).parts,model.parts);
    assert.equal(await repo.latestModel(99,7),undefined);
  }
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM agent_message WHERE kind='artifact'").get()?.n,2);
});

test("reference image reaches the model with LyraForm guidance and one delivery",async t=>{
  const {runs,db}=turnFixture(t);
  const image={id:123,name:"base.png",contentType:"image/png",url:"https://example.test/base.png",size:1024};
  const service=runs([[call("generate_3d_model",{name:"底板",parts:[{shape:"box",size:[80,60,6],at:[0,0,3]}]})]]);
  Object.assign(service,{attachments:{resolveOwned:async()=>[image]},sculta:{fetch:async()=>new Response("glTF")}});
  const turn=await service.claimTurn(42,7,"按参考图建模，宽 60 mm",[{id:123}]);
  const result=await service.executeTurn(42,7,turn,()=>{});
  assert.equal(result.ok,true);
  const calls=(service as any).callModel.mock.calls;
  assert.equal(calls.length,1);
  const messages=calls[0].arguments[1];
  assert.ok(messages.some((m:any)=>m.role==="user" && m.attachments?.[0]?.url===image.url));
  assert.match(messages[0].content,/参考图主体/);
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM agent_message WHERE kind='artifact'").get()?.n,1);
});

test("accepting a LyraForm proposal uses the description without resending the original", async t=>{
  const {runs,db}=turnFixture(t);
  const proposal="LyraForm 3D 姜知眠 180mm。请确认是否接受这种单色几何近似？确认后我将直接生成三维模型。";
  const service=runs([proposal,[call("generate_3d_model",{name:"姜知眠",parts:[{shape:"box",size:[80,60,180],at:[0,0,90]}]})]]);
  const image={id:123,name:"ref.png",contentType:"image/png",url:"https://example.test/ref.png",size:7146818};
  Object.assign(service,{attachments:{resolveOwned:async()=>[image]},sculta:{fetch:async()=>new Response("glTF")}});
  for(const text of ["按图建模","接受"]){
    const turn=await service.claimTurn(42,7,text,text==="接受"?[]:[{id:123}]);
    assert.equal((await service.executeTurn(42,7,turn,()=>{})).ok,true);
  }
  const args=(service as any).callModel.mock.calls[1].arguments;
  assert.ok(args[4].some((tool:any)=>tool.name==="generate_3d_model"));
  assert.match(args[1][0].content,/用户已确认最近一条建模方案/);
  assert.ok(args[1].some((m:any)=>m.content===proposal));
  assert.ok(!args[1].some((m:any)=>m.attachments?.length));
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM agent_message WHERE kind='artifact'").get()?.n,1);
});

test("ordinary acceptance does not confirm modeling",async t=>{
  const service=turnFixture(t).runs(["是否接受这个写作方案？","好"]);
  Object.assign(service,{sculta:{}});
  for(const text of ["写一首诗","接受"]){
    const turn=await service.claimTurn(42,7,text,[]);
    await service.executeTurn(42,7,turn,()=>{});
  }
  assert.doesNotMatch((service as any).callModel.mock.calls[1].arguments[1][0].content,/用户已确认最近一条建模方案/);
});

test("explicit detailed mode routes to the visual sandbox without geometry fallback", async t=>{
  const {runs}=turnFixture(t);
  const service=runs(["请提供参考图"]);
  Object.assign(service,{sculta:{},codeSandbox:{configured:true}});
  const turn=await service.claimTurn(42,7,"LyraForm 3D 精细建模",[]);
  await service.executeTurn(42,7,turn,()=>{});
  const args=(service as any).callModel.mock.calls[0].arguments;
  assert.match(args[1][0].content,/lyraform.review/);
  assert.doesNotMatch(args[1][0].content,/20个基元/);
  assert.ok(args[4].some((t:any)=>t.name==="run_python" && t.description.includes("LyraForm")));
  assert.ok(!args[4].some((t:any)=>t.name==="generate_3d_model"));
});

test("review replay retains the checked attachments and rejects stale revisions", ()=>{
  assert.equal(requestsDetailedModel("请按图制作可拆解的三维模型"),true);
  assert.equal(requestsDetailedModel("这份计划可拆解成几步"),false);
  assert.equal(requestsDetailedModel("三维建模，支持拆解模式"),true);
  assert.equal(requestsDetailedModel("几何建模，参考三视图"),false);
  const review = new MeshReview();
  const id = "a".repeat(24);
  const request = JSON.stringify({code:"# lyraform-deliver "+id,attachmentIds:[999]});
  const original = JSON.stringify({code:"import lyraform\nlyraform.review(scene, focus=(0,0,0,.1))",attachmentIds:[12]});
  const data = {ok:true,visualEvidence:"preview_available",inspectedImages:[{name:"angles.jpg"}],stdout:"review_id "+id};
  review.record(original,data);
  const result = JSON.parse(review.expand(request));
  assert.deepEqual(result.attachmentIds,[12]);
  assert.match(result.code,/approved=/);
  review.record(original,{...data,ok:false});
  assert.match(JSON.parse(review.expand(request)).code,/Review unavailable/);
});

test("inspection is visible to the next model step and delivery replays the checked scene once", async t=>{
  const {runs,db}=turnFixture(t);
  const id = "b".repeat(24);
  const inspect = {name:"angles.jpg",contentType:"image/jpeg",size:15,dataUrl:"data:image/jpeg;base64,/9j/2Q=="};
  const source = {id:123,name:"ref.png",url:"https://example.test/source",contentType:"image/png",size:120};
  const file = {path:"model.lyraform.zip",attachmentId:200,name:"model.lyraform.zip",size:128,url:"https://example.test/result"};
  const service=runs([[call("run_python",{code:"lyraform.review(scene)",attachmentIds:[123]})],
    [call("run_python",{code:"# lyraform-deliver "+id})],"已交付"]);
  const scripts:any[]=[];
  Object.assign(service,{sculta:{},attachments:{resolveOwned:async()=>[source]},codeSandbox:{configured:true,
    async execute(_u:number,_c:number,_r:number,_i:string,args:any){
      scripts.push(args);
      return scripts.length===1 ? {ok:true,stdout:"review_id "+id,inspectedImageCount:1,
        inspectedImages:[inspect],inspectAttachments:[inspect],deliveredFiles:[]} :
        {ok:true,inspectedImages:[],inspectAttachments:[],deliveredFiles:[file],
          artifact:{kind:"document",title:"model.lyraform.zip",files:[file]}};
    }}});
  const turn=await service.claimTurn(42,7,"按图精细建模",[{id:123}]);
  await service.executeTurn(42,7,turn,()=>{});
  assert.equal(scripts.length,2);
  assert.deepEqual(scripts[1].attachmentIds,[123]);
  assert.equal(scripts[1].code,'lyraform.review(scene, approved="'+id+'")');
  assert.ok((service as any).callModel.mock.calls[1].arguments[1].some((m:any)=>m.attachments?.[0]?.name==="angles.jpg"));
  assert.equal(db.raw.prepare("SELECT COUNT(*) n FROM agent_message WHERE kind='artifact'").get()?.n,1);
});

test("project lookup for Python follows the allowed document tool only",async()=>{
  const router=(names:string[])=>new AgentToolRouter(names.map(name=>({name,description:name,parameters:{}})),"").loader;
  const args={group:"project",tool:"run_python"};
  const success=await router(["list_projects","run_python"]).execute({} as any,args);
  assert.equal((success as any).data.group,"document");
  await assert.rejects(async()=>router(["list_projects"]).execute({} as any,args));
});
