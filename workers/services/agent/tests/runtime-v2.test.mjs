import test from 'node:test';
import assert from 'node:assert/strict';
import { consumeChatStream } from '../.test-build/services/agent-run-service.js';

for (const apiStyle of ['CHAT_COMPLETIONS', 'RESPONSES']) {
  for (const count of [30, 300]) {
    test(`${apiStyle} preserves all ${count} calls and IDs in order`, async () => {
      const expected = Array.from({length:count}, (_,i) => ({
        callId: 'call-'+i, name: 'read_project_file', arguments: JSON.stringify({id:i}),
      }));
      const stream = expected.map(({callId, ...fn}, index) => {
        const event = apiStyle === 'CHAT_COMPLETIONS'
          ? {choices:[{delta:{tool_calls:[{index,id:callId,function:fn}]}}]}
          : {type:'response.output_item.done',output_index:index+2,item:{type:'function_call',call_id:callId,...fn}};
        return 'data: '+JSON.stringify(event)+'\n\n';
      }).reverse().join('');
      const result = await consumeChatStream(new Response(stream), {apiStyle}, async () => {});
      assert.deepEqual(result.toolCalls, expected);
    });
  }
}

import { AgentToolRouter } from '../.test-build/services/agent-tool-router.js';

for (const size of [100,500]) {
  test(`search and rotate in a catalog of ${size} authorized tools`, async () => {
    const defs = Array.from({length:size},(_,i)=>({name:'mcp__example__item_'+i,description:'Inspect '+i,parameters:{type:'object'}}));
    const r = new AgentToolRouter(defs,'');
    const last = defs.at(-1).name;
    assert.ok(r.visible().length <= 16);
    assert.equal((await r.searcher.execute({}, {query:last})).data.matches[0].name,last);
    await r.loader.execute({}, {names:[last,defs.at(-2).name]});
    assert.ok(r.visible().some(t=>t.name===last));
    assert.ok(r.visible().length <= 16);
    const restored = new AgentToolRouter(defs.slice(0,-1),'');
    restored.restore(r.snapshot());
    assert.ok(!restored.visible().some(t=>t.name===last));
    assert.ok(restored.visible().some(t=>t.name===defs.at(-2).name));
    await assert.rejects(restored.loader.execute({}, {names:[last]}));
  });
}

import { AgentToolRegistry } from '../.test-build/services/agent-tool-registry.js';
import { approvalRequiredForCall } from '../.test-build/services/agent-approval-policy.js';
import { RecentEvidence } from '../.test-build/services/agent-batch-scheduler.js';

test('explicit names and new manifests work without changing the loop or leaking metadata', () => {
  const tool = {name:'new_geometry_adapter',description:'demo',parameters:{type:'object'},
    manifest:{category:'modeling',aliases:['stand design']}};
  const registry = new AgentToolRegistry([tool,tool,{...tool,name:'x'.repeat(65)}]);
  assert.deepEqual(registry.rejected.map(r=>r.reason),['duplicate','invalid']);
  const router = new AgentToolRouter(registry.list(),'');
  assert.equal(router.catalog.search('stand design')[0].name,tool.name);
  assert.equal(router.visible().some(t=>t.name===tool.name),false);
  router.request([tool.name,'forbidden']);
  assert.ok(router.has('modeling'));
  assert.deepEqual(router.visible().filter(t=>t.name!=='load_tools'), [
    {name:tool.name,description:'demo',parameters:tool.parameters},
  ]);
});

test('recent evidence remains bounded and keeps advancing after 512 pages', () => {
  const evidence = new RecentEvidence();
  for (let i=0;i<800;i++) evidence.add('h:1:'+i);
  evidence.add('h:1:799');
  assert.equal(evidence.size,512);
  assert.equal(evidence.revision,800);
});

test('direct access has its own journal while approval-managed calls retain their guard', () => {
  assert.equal(approvalRequiredForCall('ask','send_email',{},undefined,true),true);
  assert.equal(approvalRequiredForCall('full_access','send_email',{},undefined,true),false);
  assert.equal(approvalRequiredForCall('full_access','mcp__unknown',{},undefined,false),true);
  assert.equal(approvalRequiredForCall('smart','mcp__x__remove',{},'remove',false),true);
  assert.equal(approvalRequiredForCall('full_access','get_user_location',{},undefined,false),true);
});

import { AgentToolExecutionPipeline, scopedBatchGrant } from '../.test-build/services/agent-tool-runtime.js';

test('an approved batch is bound to owner, turn, invocation, expiry and exact arguments', async () => {
  const ctx = {userId:1,conversationId:3,runVersion:5,invocationId:'batch',idempotencyKey:'stable',signal:new AbortController().signal};
  const calls = [1,2].map(id=>({name:'save',invocationId:String(id),arguments:{id}}));
  const executed = [];
  const tools = new Map([['save',{
    definition:()=>({name:'save',parameters:{},readOnly:false}),
    execute:async c=>{executed.push(c.idempotencyKey);return {ok:true};},
  }]]);
  const pipe = expiry => new AgentToolExecutionPipeline(tools,{approvedScope:scopedBatchGrant(ctx,expiry,calls)});
  const approved = pipe(Date.now()+60000);
  await assert.rejects(approved.executeBatch(calls,{...ctx,userId:2}));
  await assert.rejects(approved.executeBatch(calls,{...ctx,runVersion:6}));
  await assert.rejects(approved.executeBatch([calls[0],{...calls[1],arguments:{id:3}}],ctx));
  await assert.rejects(pipe(0).executeBatch(calls,ctx));
  assert.deepEqual(executed,[]);
  await approved.executeBatch(calls,ctx);
  assert.deepEqual(executed,['stable:1','stable:2']);
});

import { PDFDocument } from 'pdf-lib';
import { presentationPdfTool } from '../.test-build/services/presentation-pdf-tool.js';

test('PPT export binds ownership, exact version and ordered previews to a readable PDF', async () => {
  const reads = [];
  let output;
  const service = {action: async (owner,id,op,params) => {
    assert.equal(owner,42);
    assert.equal(op,'get');
    assert.equal(params.version,3);
    return {id,conversationId:7,version:3,status:'completed',deck:{slides:[{},{}]},files:{previews:[{id:12},{id:7}]}};
  }};
  const tool = presentationPdfTool(service,{
    async readOwnedBytes(owner,id) {
      assert.equal(owner,42);
      reads.push(id);
      return {contentType:'image/png',bytes:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')};
    },
    async upload(owner,file) {
      assert.equal(owner,42);
      output = await PDFDocument.load(file.bytes);
      return {name:file.name,id:15,size:file.size,contentType:file.type,url:'https://local.invalid/file'};
    },
  });
  const ctx = {userId:42,conversationId:7,signal:new AbortController().signal,invocationId:'a',runVersion:1};
  const args = {id:'deck',version:3};
  await assert.rejects(tool.execute({...ctx,conversationId:8},args));
  assert.deepEqual(reads,[]);
  const result = await tool.execute(ctx,args);
  assert.deepEqual(reads,[12,7]);
  assert.equal(output.getPageCount(),2);
  assert.equal(result.data.artifact.files[0].attachmentId,15);
  const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  let pdfFromJson;
  const jsonOnDemand = presentationPdfTool({ action: async (_owner, id, op, params) => op === 'render-previews'
    ? { previews: [pngB64, pngB64] }
    : { id, conversationId: 7, version: params.version, status: 'completed', deck: { slides: [{}, {}] }, files: { previews: [] } }
  }, {
    async readOwnedBytes() { assert.fail('must not read stored PNG'); },
    async upload(_owner, file) { pdfFromJson = await PDFDocument.load(file.bytes); return { name: file.name, id: 22, size: file.size, contentType: file.type, url: 'https://local.invalid/pdf' }; },
  });
  const onDemandResult = await jsonOnDemand.execute(ctx, args);
  assert.equal(pdfFromJson.getPageCount(), 2);
  assert.equal(onDemandResult.data.artifact.files[0].attachmentId, 22);
  const noRenderer = presentationPdfTool({ action: async (_owner, id, op, params) => op === 'render-previews'
    ? { previews: [] }
    : { id, conversationId: 7, version: params.version, status: 'completed', deck: { slides: [{}] }, files: { previews: [] } }
  }, { async readOwnedBytes() { assert.fail('must not read'); }, async upload() { assert.fail('must not upload'); } });
  await assert.rejects(noRenderer.execute(ctx, args), err => err.message.includes('未生成 PNG 预览'));
});

test('a partial member never silently disappears from an otherwise executable batch',async()=>{
  const event = {choices:[{delta:{tool_calls:[
    {index:0,id:'one',function:{name:'read_webpage',arguments:'{}'}},
    {index:19,id:'two',function:{name:'send_email',arguments:''}},
  ]}}]};
  await assert.rejects(consumeChatStream(new Response('data: '+JSON.stringify(event)+'\n\n'),
    {apiStyle:'CHAT_COMPLETIONS'},async()=>{}));
});

test("Responses distinguishes missing, replaced and echoed prompt cache keys without returning their values", async () => {
  for (const [key, expected] of [[undefined,"absent"], [null,"null"], ["other-key","different"], ["original-key","match"]]) {
    const event = {type:"response.completed",response:{prompt_cache_key:key,usage:{input_tokens:40000,output_tokens:6,input_tokens_details:{cached_tokens:38000}}}};
    const result = await consumeChatStream(new Response("data: "+JSON.stringify(event)+"\n\n"),{apiStyle:"RESPONSES"},async()=>{},undefined,"original-key");
    assert.equal(result.cacheKeyEcho,expected);
    assert.equal(result.reportedCache,38000);
    assert.doesNotMatch(JSON.stringify(result),/other-key|original-key/);
  }
});
