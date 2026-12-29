import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentPresentationTaskService } from '../.test-build/services/agent-presentation-task-service.js';
import { parsePresentationDeck } from '../.test-build/services/agent-presentation-validation.js';
import { HttpPresentationRendererMapper } from '../.test-build/mappers/http-presentation-renderer-mapper.js';
import { handleAgentPresentationRequest } from '../.test-build/controllers/agent-presentation-controller.js';
import { createPresentationTools } from '../.test-build/services/agent-presentation-tool-adapters.js';
import { DurableAgentPresentationMapper } from '../.test-build/mappers/durable-agent-presentation-mapper.js';
import { preparePresentationDeck } from '../.test-build/services/agent-presentation-preparation.js';

const id = 'a'.repeat(32);
const deck = { title: 'Deck', slides: [{ title: 'One', bullets: ['First'] }, { title: 'Two', bullets: ['Second'] }] };
const input = { id, userId: 7, conversationId: 9, deck };

test('structured story and factual chart survive preparation without flattening into bullet lists', () => {
  const rich = {title:'A useful story',slides:[
    {title:'Turn research into a deliverable',layout:'process',bullets:[],subtitle:'A reviewable workflow',takeaway:'Review evidence before sharing',
      blocks:[{heading:'Collect',body:'Import the source documents'},{heading:'Verify',body:'Check citations and unresolved questions'}]},
    {title:'Provided dataset',layout:'chart',bullets:[],chart:{unit:'',caption:'User-provided sample, not product performance',points:[{label:'A',value:0},{label:'B',value:12.5}]}}
  ]};
  const parsed=parsePresentationDeck(rich);
  assert.deepEqual(preparePresentationDeck(rich),{deck:parsed,adjustedSlides:0});
  assert.equal(parsed.slides[0].blocks[1].body,'Check citations and unresolved questions');
  assert.equal(parsed.slides[1].chart.points[1].value,12.5);
  for (const invalid of [
    {...rich.slides[1],chart:{...rich.slides[1].chart,points:[{label:'A',value:NaN},{label:'B',value:2}]}},
  ]) assert.throws(()=>parsePresentationDeck({title:'Bad',slides:[invalid]}));
  assert.doesNotThrow(() => parsePresentationDeck({title:'Agent decides',slides:[
    {...rich.slides[0],bullets:['Must not disappear']},
    {...rich.slides[0],layout:'comparison',blocks:[...rich.slides[0].blocks,{heading:'Third',body:'Agent may choose this structure'}]},
    {...rich.slides[1],chart:undefined},
  ]}));
});

test('preparation preserves Agent layout, all content and notes without count-based rewriting', () => {
  const value = {title:'Agent decides',slides:[
    {title:'Cover',layout:'cover',bullets:['A','B','C']},
    {title:'Columns',layout:'columns',bullets:['One','Two','Three','Four','Five']},
    {title:'Details',layout:'bullets',bullets:['1','2','3','4','5','Sixth detail'],notes:'Original notes'},
    {title:'Blocks',layout:'bullets',bullets:[],blocks:[{heading:'Answer',body:'Return evidence'}]},
  ]};
  const before = structuredClone(value);
  assert.deepEqual(preparePresentationDeck(value), {deck:parsePresentationDeck(value),adjustedSlides:0});
  assert.deepEqual(value,before);
  assert.equal(preparePresentationDeck(value).deck.slides[2].bullets[5],'Sixth detail');
  assert.equal(preparePresentationDeck(value).deck.slides[3].blocks[0].body,'Return evidence');
});

test('canvas keeps custom composition, palette and owned image references', () => {
  const value={title:'Subject-specific design',palette:{background:'#102034',foreground:'#ffffff',muted:'#aabbcc',accent:'#ffcc88',surface:'#203040'},slides:[{
    title:'Pet nutrition',layout:'canvas',background:'#faf3e7',elements:[
      {type:'image',assetId:7,x:720,y:0,width:560,height:720,fit:'cover',alt:'A pet food concept image'},
      {type:'text',text:'Practical feeding advice',x:64,y:100,width:600,height:160,fontSize:48,color:'#102034'},
      {type:'svg',svg:'<svg viewBox="0 0 10 10"><path d="M0 0L10 10"/></svg>',x:64,y:400,width:120,height:120},
    ],bullets:[],notes:'Concept illustration, not an actual brand',sources:[],
  }]};
  const result=preparePresentationDeck(value);
  assert.deepEqual(result.deck, {...value,language:'zh-CN',theme:'navy'});
  assert.equal(result.adjustedSlides,0);
  const partial = {...value.slides[0].elements[1],x:1200};
  assert.deepEqual(parsePresentationDeck({...value,slides:[{...value.slides[0],elements:[partial]}]}).slides[0].elements,[partial]);
  for (const element of [
    {...value.slides[0].elements[0],assetId:undefined},
    {...value.slides[0].elements[0],attachmentId:9},
    {...partial,x:1280}, {...partial,x:-600}, {...partial,y:720}, {...partial,y:-160},
    {...value.slides[0].elements[1],fontSize:NaN},
    {...value.slides[0].elements[1],color:'url(https://evil.test)'},
  ]) assert.throws(()=>parsePresentationDeck({...value,slides:[{...value.slides[0],elements:[element]}]}));
});

test('technical limits reject invalid payloads explicitly rather than hiding original text in notes', () => {
  assert.throws(()=>preparePresentationDeck({title:'Deck',slides:[{title:'Page',bullets:['A'.repeat(121)]}]}));
  assert.throws(()=>preparePresentationDeck({title:'Deck',slides:[{title:'Page',bullets:['abc\u0000def']}]}));
  assert.throws(()=>preparePresentationDeck({title:'Deck',slides:[{title:'Page',sources:[{title:'X',url:'javascript:alert(1)'}]}]}));
  const parsed=parsePresentationDeck(deck);
  assert.deepEqual(preparePresentationDeck(parsed),{deck:parsed,adjustedSlides:0});
});

test('PPT tool submits the exact Agent plan once under its invocation key', async () => {
  let calls=0;
  const tools=createPresentationTools({async create(user,conversation,key,value){
    calls++; assert.equal(user,7);assert.equal(conversation,9);assert.equal(key,'original-invocation');
    assert.equal(value.slides[0].layout,'cover');
    assert.deepEqual(value.slides[0].bullets,['One','Two','Three']);
    return {...value,id,deck:value,status:'queued',version:1};
  }},async()=>{});
  const result=await tools.get('create_presentation').execute({userId:7,conversationId:9,runVersion:1,idempotencyKey:'original-invocation',invocationId:'original-invocation',signal:new AbortController().signal},
    {title:'Deck',slides:[{title:'Page',layout:'cover',bullets:['One','Two','Three']}]});
  assert.equal(calls,1); assert.equal(result.ok,true); assert.doesNotMatch(result.answer,/自动适配/);
});
function fixture(render = async () => ({ pptx: new Uint8Array([80,75]), source: new Uint8Array([1]), previews: [new Uint8Array([2]),new Uint8Array([3])] })) {
  const values = new Map(), files = new Map();
  let serial = 0, renders = 0;
  const storage = {
    async get(key) { return structuredClone(values.get(key)); },
    async put(key, value) { values.set(key, structuredClone(value)); },
    async setAlarm(time) { values.set('alarm',time); }, async deleteAlarm() { values.delete('alarm'); },
  };
  const attachments = {
    async upload(userId,file) { const ref = { id: ++serial, url: `https://files.test/${serial}`, name: file.name }; files.set(serial,{userId,ref}); return ref; },
    async resolveOwned(userId,ids) { return ids.map(id => { assert.equal(files.get(id).userId,userId); return files.get(id).ref; }); },
  };
  const renderer = { async render(value) { renders++; return render(value); } };
  const make = () => new AgentPresentationTaskService(storage,renderer,attachments);
  return { service: make(), make, storage, values, files, renderer, renders: () => renders };
}

test('a directed chart revision changes just the requested page and retains the unrounded source', async () => {
  const f = fixture();
  const chart = {unit:'人',caption:'示例数据',points:[
    {label:'18:30',value:79},{label:'19:00',value:94},{label:'19:30',value:42},
  ]};
  const slide = {title:'到馆人数的变化',layout:'directed',chart,notes:'观察',sources:[{title:'统计',url:'https://example.org/'}]};
  const original = preparePresentationDeck({title:'晚间',slides:[slide,deck.slides[1]]}).deck;
  await f.service.start({...input,deck:original});
  await f.service.alarm();
  assert.ok(original.slides[0].elements.some(e=>e.svg?.includes('polyline')));
  const tools = createPresentationTools({async action(owner,key,action,args){
    assert.equal(key,id);
    await f.service.mutate(owner,action,args);
    return f.service.view(owner);
  }},async()=>{});
  const create = tools.get('create_presentation').definition().parameters.properties.slides.items;
  const revise = tools.get('revise_presentation_slide');
  const edit = revise.definition().parameters.properties.slide;
  for (const schema of [create,edit]) {
    assert.ok(schema.properties.layout.enum.includes('directed'));
    assert.deepEqual(schema.properties.chart.properties.display.enum,['auto','line','columns','dot','bars','partition']);
    assert.equal(schema.properties.chart.properties.emphasis.maxItems,8);
  }
  await revise.execute({userId:7,conversationId:9,idempotencyKey:'change-12345',signal:new AbortController().signal},
    {id,expectedVersion:1,slideIndex:0,slide:{...slide,chart:{...chart,display:'columns',emphasis:['19:30']}}});
  await f.service.alarm();
  const latest = await f.service.view(7);
  assert.equal(latest.status,'completed');
  assert.equal(latest.version,2);
  assert.deepEqual(latest.deck.slides[1],original.slides[1]);
  assert.deepEqual((await f.service.view(7,1)).deck,original);
  const changed = latest.deck.slides[0];
  assert.deepEqual(changed.chart,chart);
  assert.deepEqual(changed.sources,slide.sources);
  assert.equal(changed.notes,slide.notes);
  assert.ok(!changed.elements.some(e=>e.svg));
  assert.equal(changed.elements.find(e=>e.text==='19:30').bold,true);
  assert.equal(changed.elements.find(e=>e.text==='19:00').bold,false);
});

test('review pages are transient, owner and conversation scoped, and pinned before and after rendering',async()=>{
  const f = fixture();
  let calls=0;
  f.renderer.reviewPages = async d=>{
    calls++;
    assert.equal(d.slides.length,2);
    return ['one','two'];
  };
  await f.service.start(input);
  await assert.rejects(f.service.reviewPages(7,9,1),{status:409});
  await f.service.alarm();
  await assert.rejects(f.service.reviewPages(8,9,1),{status:404});
  await assert.rejects(f.service.reviewPages(7,8,1),{status:404});
  await assert.rejects(f.service.reviewPages(7,9,2),{status:409});
  assert.equal(calls,0);
  assert.deepEqual(await f.make().reviewPages(7,9,1),['one','two']);
  f.renderer.reviewPages = async ()=>['one'];
  await assert.rejects(f.service.reviewPages(7,9,1),{status:409});
  f.renderer.reviewPages = async ()=>{
    await f.service.mutate(7,'revise',{expectedVersion:1,requestId:'change-12345',slideIndex:0,slide:{title:'New'}});
    return ['stale','stale'];
  };
  await assert.rejects(f.service.reviewPages(7,9,1),{status:409});
  await assert.rejects(f.service.reviewPages(7,9,1),{status:409});
  assert.equal(f.files.size,2);
  assert.doesNotMatch(JSON.stringify([...f.values]),/stale/);
});

test('review transport requests only bounded JPEGs for the expected revision and every page',async()=>{
  const revision='b243a950e9f85998705551fb1b77c6459573ff39';
  const jpeg=Buffer.from([255,216,255,224,0,255,217]).toString('base64');
  const valid={revision,previews:[jpeg,jpeg]};
  let response=valid;
  const client=new HttpPresentationRendererMapper('https://render.example.org','token',async req=>{
    assert.equal(req.url,'https://render.example.org/v1/render?previews=review');
    assert.equal(req.headers.get('authorization'),'Bearer token');
    assert.equal(req.redirect,'manual');
    return Response.json(response);
  });
  assert.deepEqual(await client.reviewPages(deck,[]),valid.previews);
  for (response of [{...valid,revision:'old'},{revision,previews:[jpeg]},
    {revision,previews:['iVBORw==',jpeg]},{revision,previews:[jpeg,'/9j/']},
    {revision,previews:[jpeg,Buffer.alloc(256*1024+1).toString('base64')]}]) {
    await assert.rejects(client.reviewPages(deck,[]),{status:502});
  }
});

test('draft combines heading collision and contrast repair, leaves crowded scenes and later edits in place',async()=>{
  for (const blocked of [false,true]) {
    const heading={type:'text',x:80,y:150,width:1100,height:120,fontSize:56,bold:true,color:'#000000'};
    const slide={title:'封面',layout:'canvas',background:'#FFFFFF',elements:[
      {...heading,text:'图书馆延长开放时间'},{...heading,text:'自习区试点八周计划'},
      {type:'text',x:80,y:blocked?285:370,width:900,height:80,fontSize:25,color:'#FFFFFF',text:'说明'},
    ]};
    const f=fixture(async d=>({
      pptx:new Uint8Array([80,75]),source:new Uint8Array([1]),previews:[],
      visualIssues:d.slides[0].elements[2].color==='#FFFFFF'?[{page:0,element:2,contrast:1,color:'#101615'}]:[],
    }));
    await f.service.start({...input,deck:{title:'测试',slides:[slide]}});
    await f.service.alarm();
    const first=await f.service.view(7);
    assert.equal(f.renders(),2);
    const [a,b,c]=first.deck.slides[0].elements;
    assert.equal(blocked ? b.y===a.y : b.y>a.y+a.height,true);
    assert.equal(c.color,'#101615');
    assert.deepEqual(first.visualReview,{changed:[1],remaining:[],...(blocked?{collisions:[1]}:{})});
    await f.service.mutate(7,'revise',{expectedVersion:1,requestId:'change-12345',slideIndex:0,slide});
    await f.service.alarm();
    const second=await f.service.view(7);
    assert.equal(f.renders(),3);
    assert.equal(second.deck.slides[0].elements[1].y,150);
    assert.deepEqual(second.visualReview,{changed:[],remaining:[1],collisions:[1]});
  }
});

test('durable PPT survives reconstruction, refreshes owned file references and duplicate start does not rerender', async () => {
  const f = fixture();
  await f.service.start(input);
  assert.equal((await f.service.view(7)).status,'queued');
  await f.make().alarm();
  await f.service.start(input);
  await f.service.alarm();
  const view = await f.service.view(7);
  assert.equal(view.status,'completed');
  assert.equal(view.files.previews.length,0);
  assert.equal(f.files.size,2);
  const transient = await f.service.renderPreviews(7);
  assert.equal(transient.length,2);
  assert.equal(f.files.size,2);
  assert.equal(f.renders(),2);
  assert.equal(f.values.has('alarm'),false);
  await assert.rejects(f.service.view(8),error => error.status === 404);
});

test('single-slide revision preserves all other content and historical download; request replay is idempotent', async () => {
  const f = fixture(); await f.service.start(input); await f.service.alarm();
  const old = await f.service.view(7);
  const change = { expectedVersion: 1, requestId: 'request-1234', slideIndex: 1, slide: { title:'Revised',bullets:['Changed'] } };
  await f.service.mutate(7,'revise',change);
  await f.service.mutate(7,'revise',change);
  let latest = await f.service.view(7);
  assert.equal(latest.version,2);
  assert.deepEqual(latest.deck.slides[0],old.deck.slides[0]);
  assert.equal(latest.deck.slides[1].title,'Revised');
  assert.equal((await f.service.view(7,1)).files.pptx.id,old.files.pptx.id);
  await assert.rejects(f.service.mutate(7,'revise',{...change,requestId:'new-request',expectedVersion:1}),error => error.status === 409);
  await f.service.alarm();
  latest = await f.service.view(7);
  assert.equal(latest.status,'completed');
  assert.equal(latest.history.length,2);
});

test('cancel during render fences late uploads and retry uses a new attempt', async () => {
  let release;
  const f = fixture(() => new Promise(resolve => {release = resolve;}));
  await f.service.start(input);
  const alarm = f.service.alarm();
  await new Promise(resolve => setTimeout(resolve,0));
  await f.service.mutate(7,'cancel',{expectedVersion:1,requestId:'cancel-1234'});
  release({pptx:new Uint8Array([1]),source:new Uint8Array([1]),previews:[]});
  await alarm;
  assert.equal((await f.service.view(7)).status,'cancelled');
  assert.equal(f.files.size,0);
  await f.service.mutate(7,'retry',{expectedVersion:1,requestId:'retry-1234'});
  assert.equal((await f.service.view(7)).status,'queued');
  assert.equal(f.values.get('version:1').attempt,2);
});

test('interrupted render fails under watchdog and never repeats a provider call automatically', async () => {
  const f = fixture(); await f.service.start(input);
  f.values.set('version:1',{...f.values.get('version:1'),status:'rendering'});
  await f.make().alarm(); await f.make().alarm();
  assert.equal((await f.service.view(7)).status,'failed');
  assert.equal(f.renders(),0);
});

test('PPT validates bounds, link protocols, slide indexes and expected owner before any mutation', async () => {
  assert.throws(() => parsePresentationDeck({...deck,slides:[]}));
  assert.doesNotThrow(() => parsePresentationDeck({...deck,slides:[{title:'x',layout:'cover',bullets:['1','2','3']}]}));
  assert.throws(() => parsePresentationDeck({...deck,slides:[{title:'x',sources:[{title:'x',url:'javascript:alert(1)'}]}]}));
  const f = fixture(); await f.service.start(input);
  await assert.rejects(f.service.mutate(8,'cancel',{expectedVersion:1,requestId:'cancel-1234'}),error => error.status===404);
  assert.equal((await f.service.view(7)).status,'queued');
});

test('public PPT controller resolves identity before reading body; private resources stay owner-scoped', async () => {
  const denied = await handleAgentPresentationRequest(new Request(`https://app.test/api/agent/presentations/${id}`),{action(){throw new Error('must not run');}},async()=>new Response(null,{status:401}));
  assert.equal(denied.status,401);
  let called;
  const response = await handleAgentPresentationRequest(new Request(`https://app.test/api/agent/presentations/${id}/cancel`,{method:'POST',body:JSON.stringify({expectedVersion:1,requestId:'cancel-1234'})}),{async action(...args){called=args;return {id};}},async()=>7);
  assert.equal(response.status,200);
  assert.equal(called[0],7);
  assert.equal(called[2],'cancel');
  const large = await handleAgentPresentationRequest(new Request(`https://app.test/api/agent/presentations/${id}/revise`,{method:'POST',body:'x'.repeat(512 * 1024 + 1)}),{action(){assert.fail('Oversized body must not execute');}},async()=>7);
  assert.equal(large.status,413);
});

test('renderer rejects redirects and malformed assets without exposing credentials', async () => {
  let request;
  const mapper = new HttpPresentationRendererMapper('https://renderer.test','secret-value',async value => {request=value;return new Response('secret-value',{status:302,headers:{location:'https://evil.test'}});});
  await assert.rejects(mapper.render(parsePresentationDeck(deck)),error => !error.message.includes('secret-value') && error.status===502);
  assert.equal(request.redirect,'manual');
  assert.equal(request.headers.get('authorization'),'Bearer secret-value');
});

test('renderer validates pinned revision, quality receipt, JSON scene and PPTX signatures without requiring PNGs', async () => {
  const requests = [];
  const jsonOutput = {revision:'b243a950e9f85998705551fb1b77c6459573ff39',quality:{passed:true},pptx:btoa('PK00'),previews:[],source:{deck}};
  const jsonMapper = new HttpPresentationRendererMapper('https://renderer.test','secret',async value => {requests.push(value.url);return Response.json(jsonOutput);});
  const rendered = await jsonMapper.render(parsePresentationDeck(deck));
  assert.equal(new URL(requests[0]).searchParams.get('previews'),'0');
  assert.equal(rendered.previews.length,0);
  const legacyOutput = {...jsonOutput,previews:[btoa(String.fromCharCode(137,80,78,71)),btoa(String.fromCharCode(137,80,78,71))]};
  const legacyMapper = new HttpPresentationRendererMapper('https://renderer.test','secret',async()=>Response.json(legacyOutput));
  assert.equal((await legacyMapper.render(parsePresentationDeck(deck))).previews.length,2);
  jsonOutput.quality.passed=false;
  await assert.rejects(jsonMapper.render(parsePresentationDeck(deck)));
});

test('PPT tools preserve invocation identity, read-only query policy and deterministic task ids', async () => {
  let request, calls=0;
  const mapper = new DurableAgentPresentationMapper({idFromName:name=>name,get:name=>({async fetch(value){calls++;request=await value.json();return Response.json({data:{id:name}});}})});
  const first = await mapper.create(7,9,'invocation-1234',deck);
  const second = await mapper.create(7,9,'invocation-1234',deck);
  assert.equal(first.id,second.id); assert.equal(request.userId,7); assert.equal(calls,2);
  const events=[];
  const tools=createPresentationTools({async create(){return {id,status:'queued'};}},async(type,data)=>events.push({type,data}));
  assert.equal(tools.get('get_presentation').definition().readOnly,true);
  assert.equal(tools.get('create_presentation').definition().readOnly,false);
  await tools.get('create_presentation').execute({userId:7,conversationId:9,idempotencyKey:'call-1234',invocationId:'call-1234',signal:new AbortController().signal},deck);
  assert.equal(events[0].data.invocationId,'call-1234');
});

test('Agent can retry a failed render and receives actionable layout errors', async () => {
  let called;
  const tools = createPresentationTools({ async action(...args) { called = args; return {id,status:'queued'}; } }, async()=>{});
  const context = {userId:7,conversationId:9,idempotencyKey:'retry-123456',invocationId:'retry-123456',signal:new AbortController().signal};
  const result = await tools.get('retry_presentation').execute(context,{id,expectedVersion:2});
  assert.equal(result.ok,true);
  assert.equal(called[2],'retry');
  assert.equal(called[3].expectedVersion,2);
  assert.equal(tools.get('retry_presentation').definition().readOnly,false);
  const mapper = new HttpPresentationRendererMapper('https://renderer.test','secret',async()=>Response.json({detail:'PPT_TEXT_FIT: slide 2 element 3 needs more height'},{status:422}));
  await assert.rejects(mapper.render(parsePresentationDeck(deck)),error=>error.status===422 && error.message.includes('slide 2 element 3'));
});

test('a missing owned source does not hide the durable task status or recovery controls', async()=>{
 const f=fixture();await f.service.start(input);
 const {PresentationError}=await import('../.test-build/services/agent-presentation-validation.js');
 const service=new AgentPresentationTaskService(f.storage,{}, {resolveOwned:async()=>[]},callback=>callback(),{references:async()=>{throw new PresentationError(404,'missing');}});
 const view=await service.view(7);assert.equal(view.status,'queued');assert.deepEqual(view.assets,[]);
});

test('small canvas PPT_TEXT_FIT errors auto-expand once and complete; large overflows still fail', async()=>{
 const {PresentationError}=await import('../.test-build/services/agent-presentation-validation.js');
 const canvasDeck={title:'Deck',slides:[{title:'Page',layout:'canvas',elements:[
  {type:'text',text:'Three lines',x:60,y:120,width:400,height:100,fontSize:25},
 ]}]};
 const f=fixture(async value=>{
  const h=value.slides[0].elements[0].height;
  if(h<101.25) throw new PresentationError(422,'PPT_TEXT_FIT: page 1 element 1 needs 101px height, has 100px; enlarge the box or rewrite the text');
  return {pptx:new Uint8Array([80,75]),source:new Uint8Array([1]),previews:[new Uint8Array([2])]};
 });
 await f.service.start({id,userId:7,conversationId:9,deck:canvasDeck});
 await f.service.alarm();
 const view=await f.service.view(7);
 assert.equal(view.status,'completed');
 assert.equal(f.renders(),2);
 assert.equal(view.deck.slides[0].elements[0].height,102);

 const large=fixture(async()=>{throw new PresentationError(422,'PPT_TEXT_FIT: page 1 element 1 needs 220px height, has 100px; enlarge the box or rewrite the text');});
 await large.service.start({id,userId:7,conversationId:9,deck:canvasDeck});
 await large.service.alarm();
 assert.equal((await large.service.view(7)).status,'failed');
 assert.equal(large.renders(),1);
});

test('two-line labels expand inside an existing background but stop before neighbouring content',async()=>{
  const {PresentationError}=await import('../.test-build/services/agent-presentation-validation.js');
  for (const blocked of [true,false]) {
    const elements=[
      {type:"shape",x:0,y:20,width:300,height:180,fill:"#123456"},
      {type:"text",x:30,y:50,width:180,height:52,fontSize:25,text:"Courtyard\nBuffer"},
    ];
    if(blocked) elements.push({type:"shape",shape:"line",x:0,y:110,width:300,height:2});
    const f=fixture(async d=>{
      if(d.slides[0].elements[1].height<68) throw new PresentationError(422,"PPT_TEXT_FIT: page 1 element 2 needs 68px height, has 52px");
      return {pptx:new Uint8Array([80,75]),source:new Uint8Array([1]),previews:[new Uint8Array([2])]};
    });
    await f.service.start({...input,deck:{title:"Library",slides:[{title:"Hall",layout:"canvas",elements}]}});
    await f.service.alarm();
    assert.equal((await f.service.view(7)).status,blocked?"failed":"completed");
    assert.equal(f.renders(),blocked?1:2);
  }
});

test('director alternates a spread, a native route diagram and portrait with one palette', () => {
  const elements = [{type:'image', assetId:5, x:0,y:0,width:1280,height:720}];
  const blocks = ['入口','书架','阅览室'].map(heading=>({heading,body:'说明'}));
  const result = preparePresentationDeck({title:'图书馆',slides:[
    {title:'春日阅读',layout:'directed',elements},
    {title:'动线',layout:'directed',blocks},
    {title:'阅读',layout:'directed',elements}
  ]}).deck;
  assert.equal(result.slides[0].elements[0].width,1280);
  assert.equal(result.slides[1].elements.filter(e=>e.shape==='ellipse').length,3);
  assert.equal(result.slides[2].elements[0].width,610);
  assert.deepEqual(parsePresentationDeck(result),result);
});

test('visual feedback retries once and accepts only a verified improvement',async()=>{
  for (const improves of [true,false]) {
    const f = fixture(async d=>({
      pptx:new Uint8Array([80,75]),source:new Uint8Array([1]),previews:[new Uint8Array([1])],
      visualIssues: improves && d.slides[0].elements[0].color==='#FFFFFF' ? [] :
        [{page:0,element:0,contrast:1.2,color:'#FFFFFF'}]
    }));
    const draft={title:'Dark',slides:[{title:'Cover',layout:'canvas',elements:[
      {type:'text',text:'Title',color:'#111111',x:50,y:100,width:400,height:120}
    ]}]};
    await f.service.start({...input,deck:draft});
    await f.service.alarm();
    const view=await f.service.view(7);
    assert.equal(f.renders(),2);
    assert.equal(view.deck.slides[0].elements[0].color,improves?'#FFFFFF':'#111111');
    assert.deepEqual(view.visualReview.remaining,improves?[]:[1]);
  }
});
