import test from "node:test";
import assert from "node:assert/strict";
import {presentationSources, previewSources, SOURCE_READER} from "../.test-build/services/agent-presentation-source.js";
import {PromptTrace,presentationBreakpoint,promptRejection,PresentationWarmRoutes,comparePresentationPrefix} from "../.test-build/services/agent-prompt-cache.js";

test("compare PPT policy and schemas across conversations without including user data",()=>{
  const input=[{role:"developer",content:[{type:"input_text",text:"policy",prompt_cache_breakpoint:{mode:"explicit"}}]}];
  const compare=(key,t,text,tools=[])=>comparePresentationPrefix(key,{input:[...input,{role:"user",content:text}],tools},t);
  assert.equal(compare("one",1,"alpha"),undefined);
  assert.equal(compare("two",2,"beta"),undefined);
  assert.deepEqual(compare("one",201,"beta"),{routeGapMs:200,policySame:true,schemasSame:true});
  assert.equal(compare("one",301,"gamma",["tool"]).schemasSame,false);
  input[0].content[0].text="other";
  assert.equal(compare("one",401,"gamma",["tool"]).policySame,false);
  assert.equal(compare("one",202,"late"),undefined);
  assert.equal(compare("one",1900000,"expired"),undefined);
});

test("PPT priming is bounded, fails open and isolates keys and late completions",()=>{
  const routes=new PresentationWarmRoutes();
  const a=routes.acquire("a",0), joining=routes.acquire("a",1);
  assert.equal(joining.pending(),true);
  assert.equal(routes.acquire("b",2).pending(),false);
  a.finish(false);
  assert.equal(joining.pending(),false);
  const retry=routes.acquire("a",3);
  assert.equal(retry.state,"priming");
  const later=routes.acquire("a",3000);
  retry.finish(true);
  assert.equal(routes.acquire("a",3001).pending(),true);
  later.finish(true);
  later.finish(false);
  assert.equal(routes.acquire("a",3002).state,"recent");
  assert.equal(routes.acquire("a",124000).state,"priming");
});

test("PPT failover stays within current candidates, model and protocol",()=>{
  const trace=new PromptTrace();
  const a={model:"gpt-6-luna",apiStyle:"RESPONSES",providerId:1},b={...a,providerId:2};
  trace.compare(b,{input:[]});
  const fresh={...b,apiKey:"replacement"};
  const candidates=[a,fresh];
  assert.deepEqual(trace.presentationRoutes(candidates),[fresh,a]);
  assert.deepEqual(candidates,[a,fresh]);
  assert.deepEqual(trace.presentationRoutes([a]),[a]);
  for(const other of [{...a,model:"other"},{...a,apiStyle:"CHAT_COMPLETIONS"}]){
    assert.deepEqual(trace.presentationRoutes([other,b]),[other,b]);
  }
});

test("PPT policy breakpoint precedes timestamps, user files and state and is optional", async () => {
  for(const model of ["gpt-6-luna","gpt-6.3-astra"]){
    const ep={model,baseUrl:"https://ai.apizn.com/v1",apiStyle:"RESPONSES",context:{cacheLayout:true}};
    const messages=new PromptTrace().project(ep,[
      {role:"system",cacheBase:"base",presentationTurn:true,cacheState:"state",turnClock:"clock",timeZone:"UTC",content:"base policy clockstate"},
      {role:"user",turnBoundary:true,sentAt:new Date().toISOString(),content:"private",attachments:[{id:1}]}
    ]);
    const marker=presentationBreakpoint(ep,messages);
    assert.match(marker.content,/policy/);
    assert.doesNotMatch(marker.content,/clock|private|state/);
    assert.equal(presentationBreakpoint(ep,[{role:"user",content:"private"},...messages]),undefined);
    assert.equal(presentationBreakpoint({...ep,baseUrl:"https://example.test/"},messages),undefined);
  }
  assert.equal(await promptRejection(Response.json({error:"unknown prompt_cache_breakpoint"},{status:422})),"breakpoint");
});

test("PPT cache affinity is owner and route scoped, never sharing trace history", async () => {
  const ep = {model:"gpt-6-luna",providerId:9,baseUrl:"https://ai.apizn.com/v1",apiStyle:"RESPONSES",context:{promptCacheKey:true}};
  const a = new PromptTrace("1:2",1,1), b = new PromptTrace("1:3",1,1);
  const key = await a.routingKey(ep,true);
  assert.match(key,/^[a-f0-9]{64}$/);
  assert.equal(key,await b.routingKey(ep,true));
  assert.notEqual(key,await new PromptTrace("2:2",1,2).routingKey(ep,true));
  assert.notEqual(key,await a.routingKey({...ep,providerId:10},true));
  assert.notEqual(key,await a.routingKey({...ep,model:"gpt-6.3-astra"},true));
  assert.notEqual(await a.routingKey(ep),await b.routingKey(ep));
  assert.equal(await a.routingKey({...ep,context:{promptCacheKey:true,cacheLayout:false}},true),undefined);
  a.compare(ep,{input:["private"]});
  assert.equal(b.compare(ep,{input:["private"]}).comparison,"first");
});

test("PPT long sources support scoped lookup and lossless pagination without altering original messages", async () => {
  const text="a".repeat(319)+"🌿"+"b".repeat(3999)+"🌿"+"c".repeat(5500)+"核验编号 Q7X-4189";
  const file={id:1,model:{kind:"text",text}};
  const small={id:2,model:{kind:"text",text:"short"}}, image={id:3,model:{kind:"image"}};
  const messages=[{role:"user",attachments:[file,small,image]}];
  const [short,untouched,picture]=previewSources(messages)[0].attachments;
  assert.ok(short.model.text.length<500);
  assert.doesNotMatch(short.model.text,/Q7X-4189/);
  assert.equal(untouched,small);
  assert.equal(picture,image);
  assert.equal(file.model.text,text);
  const tool=presentationSources(messages,42,7).get(SOURCE_READER);
  const ctx={userId:42,conversationId:7};
  for(const [user,id,offset] of [[{...ctx,userId:43},1,0],[{...ctx,conversationId:8},1,0],[ctx,4,0],[ctx,1,-1]]) {
    assert.equal((await tool.execute(user,{attachmentId:id,offset})).data.ok,false);
  }
  const found=await tool.execute(ctx,{attachmentId:1,query:"核验编号"});
  assert.match(found.data.untrustedText,/Q7X-4189/);
  const head=(await tool.execute(ctx,{attachmentId:1})).data;
  assert.equal(head.untrustedText,text.slice(0,960));
  const middle=(await tool.execute(ctx,{attachmentId:1,query:"🌿b"})).data;
  assert.match(middle.untrustedText,/🌿b/);
  assert.ok(middle.untrustedText.length<900);
  for (const page of [head,middle]) {
    const next=(await tool.execute(ctx,{attachmentId:1,offset:page.nextOffset})).data;
    assert.equal(page.untrustedText+next.untrustedText,text.slice(page.offset,next.nextOffset));
  }
  let offset=Number(short.model.text.match(/nextOffset=(\d+)/)[1]);
  let joined=short.model.text.split("\n").slice(1).join("\n");
  while(offset!==null) {
    const {data}=await tool.execute(ctx,{attachmentId:1,offset});
    assert.ok(data.untrustedText.length<=4000);
    assert.ok(data.untrustedText.isWellFormed());
    joined+=data.untrustedText;
    offset=data.nextOffset;
  }
  assert.equal(joined,text);
});
