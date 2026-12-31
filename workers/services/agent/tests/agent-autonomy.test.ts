import assert from "node:assert/strict";
import test from "node:test";
import { call, turnFixture } from "./support/turn-fixture.js";
import { createAgentRunGraph } from "../src/agent-run-graph.js";
import { contextFor } from "../src/services/agent-context-engine.js";
import { AgentCodeSandboxService } from "../src/services/agent-code-sandbox-service.js";
import { DeliveryLedger } from "../src/services/agent-delivery-review.js";
import { requestedFiles } from "../src/services/agent-file-goal.js";
import { AgentToolRouter } from "../src/services/agent-tool-router.js";
import { CODE_SANDBOX_TOOLS } from "../src/services/agent-code-sandbox-tool-adapters.js";
import { needsBackgroundTurn } from "../src/services/agent-turn-transport.js";
import { routes } from "../src/services/agent-tool-catalog.js";
import { nativeHistory, ResponseHistoryCollector } from "../src/services/agent-response-history.js";
import { Document, Packer, Table, TableCell, TableRow, Paragraph } from "docx";

const ask = "请生成可下载的 Excel 报价单（.xlsx），雨伞单价12元，数量30，合计用公式计算。";
const quote = "雨伞单价12元，数量30，做一份能自动算总价的报价单";
const claim = "已生成 Excel 文件，可以下载了。";
const py = (code:string) => [call("run_python",{code})];

function outcome(ext?:string, id=501, formulas=1) {
  const name = "quote." + ext;
  const file = {attachmentId:id, name, size:1200, url:"https://local.invalid/"+name, checks:{formulas}};
  return {ok:!!ext,exitCode:ext ? 0 : 1,timedOut:false,durationMs:4,mountedInputs:[],stdout:"",
    stderr:ext?"":"ValueError: input",hint:"",inspectedImageCount:0,inspectedImages:[],inspectAttachments:[],
    deliveredFiles:ext?[file]:[],artifact:ext ? {id:"A"+id,name,kind:"document",entry:name,
      files:[{...file,path:name,language:ext,content:""}]} : undefined};
}

async function execute(service:any,repo:any,text:string) {
  const version = await service.claimTurn(42,7,text,[]);
  const events:{type:string;data:any}[] = [];
  const result = await service.executeTurn(42,7,version,(_:unknown,type:string,data:any)=>events.push({type,data}),"medium");
  assert.equal(result.ok,true,JSON.stringify(events.slice(-2)));
  const answer = (await repo.recentMessages(7)).filter((m:any)=>m.role==="assistant").at(-1)?.content;
  return {answer,events};
}

test("work requests surface available tools without a product keyword or hidden permissions",()=>{
  for (const content of [quote,quote+"，用Excel","生成一个可改数量自动算总价的报价单，雨伞单价12元，数量30", "帮我分析这些数的相关性"]) {
    assert.ok(needsBackgroundTurn({content,attachments:[]}));
    assert.equal(routes.image.test(content),false);
    assert.ok(new AgentToolRouter(CODE_SANDBOX_TOOLS,content).visible().some(t=>t.name==="run_python"));
    assert.ok(!new AgentToolRouter([],content).visible().some(t=>t.name==="run_python"));
  }
  assert.ok(!new AgentToolRouter(CODE_SANDBOX_TOOLS,"你好").visible().some(t=>t.name==="run_python"));
});

test("derive target formats without treating sources, alternatives or explanations as obligations",()=>{
  for (const content of [quote,ask]) assert.deepEqual(requestedFiles(content),{formats:["xlsx"],formulas:true});
  assert.deepEqual(requestedFiles("将 PDF 转成 Word，表格可编辑"),{formats:["docx"],editableTable:true});
  assert.deepEqual(requestedFiles("希望表格能修改","docx"),{formats:["docx"],editableTable:true});
  assert.equal(requestedFiles("希望表格能修改","xlsx"),undefined);
  assert.deepEqual(requestedFiles("把总价改成公式","xlsx"),{formats:["xlsx"],formulas:true});
  assert.deepEqual(requestedFiles("Convert Excel to CSV"),{formats:["csv"]});
  assert.deepEqual(requestedFiles("根据 PDF 生成 Excel 表格"),{formats:["xlsx"]});
  for (const content of ["只解释 Excel 公式，不要生成文件。","怎么生成 PDF？","导出 Excel 或 CSV","帮我整理这份 PDF 的要点，直接回复","分析一下这个表格"]) {
    assert.equal(requestedFiles(content),undefined,content);
  }
});

test("verified file requirements survive handoff and cannot be closed by a wrong receipt",()=>{
  const first = new DeliveryLedger();
  first.requireFiles(requestedFiles(ask));
  const action = py("write()")[0];
  first.observe(action,outcome("csv"));
  const renamed = outcome("xlsx");
  Object.assign(renamed.deliveredFiles[0],{contentType:"text/csv"});
  first.observe(action,renamed);
  first.observe(action,{...outcome("xlsx"),exitCode:1});
  first.observe(action,outcome("xlsx",502,0));
  const second = new DeliveryLedger(first.snapshot());
  assert.ok(second.pending);
  assert.equal(second.verifiedUnits,0);
  second.observe(action,outcome("xlsx",503));
  assert.equal(second.pending,false);
  assert.equal(new DeliveryLedger(second.snapshot()).pending,false);
});

test("model-defined delivery goals survive plan replacement, without overriding the user's requirements",()=>{
  const ledger = new DeliveryLedger();
  ledger.require({formats:["docx"],editableTable:true});
  ledger.require({formats:["pdf"]});
  assert.deepEqual(ledger.requiredFiles,{formats:["docx"],editableTable:true});
  const explicit = new DeliveryLedger();
  explicit.requireFiles(requestedFiles(ask));
  explicit.require({formats:["csv"]});
  assert.deepEqual(explicit.missingFormats,["xlsx"]);
});

test("a status update cannot replace execution or follow-up verification",async t=>{
  const {runs,repo}=turnFixture(t);
  const service:any=runs(["我马上开始处理，请稍等。",py("check()"),"我现在开始计算。",py("compute()"),"结果是 360。"]);
  let calls=0;
  service.codeSandbox={configured:true,async execute(){
    calls++;
    return {...outcome(),ok:true,exitCode:0,stdout:"360",stderr:""};
  }};
  const {answer}=await execute(service,repo,"用 Python 帮我分析这组数字 12×30");
  assert.equal(calls,2);
  assert.equal(answer,"结果是 360。");
});

test("a real missing-input question needs no additional model call",async t=>{
  const {runs,repo,bills}=turnFixture(t);
  const service:any=runs(["请提供商品清单和单价？"]);
  const {answer}=await execute(service,repo,"帮我生成一张 Excel 报价单");
  assert.match(answer,/请提供商品清单和单价/);
  assert.equal(bills.length,1);
});

test("a Word follow-up targets the last owned file, rejects a flat document and verifies its replacement",async t=>{
  const {runs,repo}=turnFixture(t);
  const first:any=runs([py("prepare()"),"文档已保存。"]);
  first.codeSandbox={configured:true,execute:async()=>outcome("docx")};
  await execute(first,repo,"生成一份 Word 文档");
  assert.equal(await repo.activeArtifact(43,7),undefined);
  assert.deepEqual((await repo.activeArtifact(42,7))?.document,{format:"docx",attachmentId:501});
  const documentCall=(content:string)=>[call("generate_document",{name:"报价单",format:"docx",content})];
  const service:any=runs([documentCall("umbrella"),documentCall("| item |\n| --- |\n| umbrella |"),"表格已核对。"]);
  let id=501;
  service.documents={async create(){return {id:++id,name:"quote.docx",url:"https://local.invalid/quote.docx",size:1234,contentType:"application/vnd.openxmlformats-officedocument.wordprocessingml.document"};}};
  service.attachments={async readOwnedBytes(userId:number,attachmentId:number){
    assert.equal(userId,42);
    const cell=new Paragraph("umbrella");
    const table=new Table({rows:[new TableRow({children:[new TableCell({children:[cell]})]})]});
    const doc=new Document({sections:[{children:[attachmentId===502?cell:table]}]});
    return {name:"quote.docx",bytes:await Packer.toBuffer(doc)};
  }};
  const {answer,events}=await execute(service,repo,"表格必须是可编辑的");
  assert.equal(answer,"表格已核对。");
  assert.equal(id,503);
  assert.deepEqual(events.filter(e=>e.type==="artifact").map(e=>e.data.files[0].attachmentId),[503]);
});

test("a premature success response is withheld, then the requested workbook is delivered",async t=>{
  const {runs,repo}=turnFixture(t);
  const service:any=runs([claim,py("export_xlsx()"),"已核对公式并生成报价单。"]);
  service.codeSandbox={configured:true,execute:async()=>outcome("xlsx")};
  const {answer,events}=await execute(service,repo,quote);
  assert.equal(answer,"已核对公式并生成报价单。");
  assert.ok(!JSON.stringify(events).includes(claim));
  assert.equal(events.filter(e=>e.type==="artifact").length,1);
});

test("an unsupported success claim is never saved or streamed, even with a question mark",async t=>{
  const {runs,repo}=turnFixture(t);
  const service:any=runs([claim,claim+"还要别的吗？"]);
  service.codeSandbox={configured:true};
  const {answer,events}=await execute(service,repo,ask);
  assert.match(answer,/尚未完成/);
  assert.ok(!JSON.stringify(events).includes(claim));
  assert.ok(!answer.includes(claim));
});

test("a wrong format triggers a changed tool decision and validation of the revised output",async t=>{
  const {runs,repo}=turnFixture(t);
  const service:any=runs([py("csv()"),claim,py("xlsx()"),"工作簿已核对。"]);
  const attempts:string[]=[];
  service.codeSandbox={configured:true,async execute(...args:any[]) {
    attempts.push(args[4].code);
    return attempts.length===1 ? outcome("csv") : outcome("xlsx",502);
  }};
  const {answer,events}=await execute(service,repo,ask);
  assert.deepEqual(attempts,["csv()","xlsx()"]);
  assert.equal(answer,"工作簿已核对。");
  assert.ok(!JSON.stringify(events).includes(claim));
});

test("an unchanged failed call is replanned without running the script twice",async t=>{
  const {runs,repo}=turnFixture(t);
  const service:any=runs([py("bad()"),py("bad()"),py("fixed()"),"核算结果为 360。"]);
  const scripts:string[]=[];
  service.codeSandbox={configured:true,async execute(...args:any[]){
    scripts.push(args[4].code);
    return scripts.length===1 ? outcome() : {...outcome(),ok:true,exitCode:0,stdout:"360",stderr:""};
  }};
  const {answer}=await execute(service,repo,"用 Python 计算 12 乘 30");
  assert.deepEqual(scripts,["bad()","fixed()"]);
  assert.equal(answer,"核算结果为 360。");
});

test("different failures keep the repair loop alive until verification succeeds",async t=>{
  const {runs,repo}=turnFixture(t);
  const service:any=runs([py("first()"),claim,py("second()"),claim,py("third()"),"结果已核验。"]);
  const scripts:string[]=[];
  service.codeSandbox={configured:true,async execute(...args:any[]){
    scripts.push(args[4].code);
    return scripts.length===3 ? outcome("xlsx") : outcome();
  }};
  const {answer,events}=await execute(service,repo,ask);
  assert.deepEqual(scripts,["first()","second()","third()"]);
  assert.equal(answer,"结果已核验。");
  assert.ok(!JSON.stringify(events).includes(claim));
});

test("a failed analysis cannot turn into a success claim after reflection",async t=>{
  const {runs,repo}=turnFixture(t);
  const service:any=runs([py("bad()"),"已完成。","已成功完成。"]);
  service.codeSandbox={configured:true,execute:async()=>outcome()};
  const {answer,events}=await execute(service,repo,"用 Python 计算 12 乘 30");
  assert.ok(!JSON.stringify(events).includes("已成功完成"));
  assert.match(answer,/尚未核实/);
});

test("native batches are paired only on the original endpoint and with unchanged call arguments",()=>{
  const collector=new ResponseHistoryCollector();
  const endpoint:any={model:"test",providerId:1,apiStyle:"RESPONSES",baseUrl:"https://local.invalid"};
  const action=call("run_python",{code:"print(1)"});
  collector.accept({type:"response.completed",response:{output:[
    {type:"reasoning",id:"rs",summary:[],encrypted_content:"opaque"},
    {type:"function_call",call_id:action.callId,name:action.name,arguments:action.arguments},
  ]}});
  const history=collector.finish(endpoint,[action]);
  assert.ok(history);
  const rows:any[]=[{role:"assistant",content:"",toolCalls:[action],responseHistory:history},
    {role:"tool",toolCallId:action.callId,content:"result"}];
  assert.equal(nativeHistory(endpoint,rows).size,2);
  assert.equal(nativeHistory(endpoint,rows,1).size,0);
  for(const change of [{providerId:2},{baseUrl:"https://other.invalid"},{model:"new"},{apiStyle:"CHAT_COMPLETIONS"}]){
    assert.equal(nativeHistory({...endpoint,...change},rows).size,0);
  }
  assert.equal(nativeHistory(endpoint,rows.slice(0,1)).size,0);
  rows[0].toolCalls=[{...action,arguments:"{}"}];
  assert.equal(nativeHistory(endpoint,rows).size,0);
});

for (const size of [199,200,1000]) test("a failed analysis is reviewed before streaming "+size+" characters",async t=>{
  const {runs,repo}=turnFixture(t);
  const draft="失".repeat(size);
  const service:any=runs([py("bad()"),draft,py("fixed()"),"核算结果为 360。"]);
  let calls=0;
  service.codeSandbox={configured:true,async execute() {
    const result=outcome();
    return ++calls===1 ? result : {...result,ok:true,exitCode:0,stdout:"360",stderr:""};
  }};
  const {answer,events}=await execute(service,repo,"用 Python 计算 12 乘 30");
  assert.equal(calls,2);
  assert.equal(answer,"核算结果为 360。");
  assert.ok(!JSON.stringify(events).includes(draft));
});

test("workspace scope is stable for one task and distinct across users, conversations and turns",async()=>{
  const seen:any[]=[];
  const sandbox=new AgentCodeSandboxService({} as any,{configured:true,async execute(input:any){
    seen.push(input);
    return {exitCode:0,timedOut:false,durationMs:1,mountedInputs:[],stdout:"",stderr:"",inspectImages:[],outputFiles:[]};
  }} as any);
  for(const [u,c,v] of [[42,7,1],[42,7,1],[43,7,1],[42,8,1],[42,7,2]]) {
    await sandbox.execute(u,c,v,"call"+seen.length,{code:"print(1)",workspaceKey:"untrusted"});
  }
  assert.match(seen[0].workspaceKey,/^[0-9a-f]{64}$/);
  assert.equal(seen[0].workspaceKey,seen[1].workspaceKey);
  assert.equal(new Set(seen.map(row=>row.workspaceKey)).size,4);
});

for (const mode of ["native","legacy","reject-items","summary-400","generic-400","repeat-read"]) {
  test("real Responses stream and D1 loop "+mode,async t=>{
    const {db,repo}=turnFixture(t);
    const {runService:service}=createAgentRunGraph({DB:db} as any);
    const model="gpt-6.3-astra";
    const endpoint={model,providerId:1,baseUrl:"https://local.invalid",apiKey:"mock",
      apiStyle:"RESPONSES",context:contextFor(mode==="legacy"?'{"*":{"nativeToolHistory":false}}':undefined,model),reasoningEfforts:["medium"]};
    const svc:any=service;
    svc.modelGateway.candidates=async()=>({managed:true,endpoints:[endpoint]});
    svc.billing.ensureAvailable=async()=>true;
    svc.billing.chargeTokens=async()=>{};
    svc.selfLearning=undefined;
    const lookup=t.mock.method(svc.repository,"recallHistory");
    const requests:any[]=[];
    let calls=0;
    t.mock.method(globalThis,"fetch",async(url:unknown,init:any)=>{
      assert.equal(String(url),"https://local.invalid/responses");
      const body=JSON.parse(init.body);
      requests.push(body);
      if(requests.length===1 && mode.endsWith("-400")) {
        return Response.json({error:{message:mode==="summary-400"?"Unsupported detailed summary":"Invalid request"}},{status:400});
      }
      if(mode==="reject-items" && requests.length===2) {
        return Response.json({error:{message:"Unsupported function_call_output item"}},{status:400});
      }
      const id=++calls;
      const output=id<=(mode==="repeat-read"?2:1) ? [
        {type:"reasoning",id:"rs_"+id,summary:[],encrypted_content:"opaque-test-marker"},
        {type:"function_call",id:"fc_"+id,call_id:"test_"+id,name:"recall_history",arguments:'{"query":"报价单"}'},
      ]:[];
      const stream:any[]=output.length ? output.map((item,output_index)=>({type:"response.output_item.done",item,output_index}))
        : [{type:"response.output_text.delta",delta:"核对完成。"}];
      stream.push({type:"response.completed",response:{id:"resp_"+id,output,usage:{input_tokens:111,output_tokens:25}}});
      return new Response(stream.map(e=>"data: "+JSON.stringify(e)+"\n\n").join("")+"data: [DONE]\n\n",
        {headers:{"content-type":"text/event-stream"}});
    });
    const {answer,events}=await execute(service,repo,"查一下历史，再根据历史整理出表格");
    assert.equal(answer,"核对完成。");
    assert.equal(requests.length,["native","legacy"].includes(mode)?2:3);
    if(mode==="summary-400") assert.equal(requests[1].reasoning.summary,"auto");
    if(mode==="generic-400") assert.equal(requests[1].reasoning,undefined);
    const input=requests.at(-1).input;
    if(mode==="legacy"||mode==="reject-items"){
      if (mode==="reject-items") assert.ok(requests[1].input.some((item:any)=>item.type==="function_call_output"));
      assert.ok(!JSON.stringify(input).includes("opaque-test-marker"));
      assert.ok(JSON.stringify(input).includes("Tool output for call_id=test_1"));
    } else {
      assert.deepEqual(input.filter((x:any)=>x.type).slice(0,3).map((x:any)=>x.type),["reasoning","function_call","function_call_output"]);
      assert.equal(input.find((x:any)=>x.type==="function_call_output").call_id,"test_1");
    }
    assert.equal(lookup.mock.callCount(),1);
    assert.ok(!JSON.stringify(events).includes("opaque-test-marker"));
  });
}
