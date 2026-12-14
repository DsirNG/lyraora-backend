import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFile,stat} from 'node:fs/promises';
import {runPrivateRelay} from '../../../scripts/agent-relay-connections.mjs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {verifyPrivateRelays,transferWithPrivateRelays} from '../../../scripts/agent-private-relay.mjs';
import {collectNamespace} from '../../../scripts/agent-object-inventory.mjs';
import {DurableTaskTransferMapper} from '../.test-build/mappers/agent-task-transfer-mapper.js';

const key=()=>randomBytes(32).toString('base64');
const epoch='synthetic-private-transfer';
const kinds=['IMAGE_TASKS','PRESENTATION_TASKS'];
const names=['image-9-2-private','presentation:'+'b'.repeat(32)];
const tasks=[['task',{done:true,started:false,userId:7,conversationId:9,runVersion:2,invocationId:'private',args:{text:'not-for-operator'}}]];
const deck=[['job',{id:'b'.repeat(32),userId:7,conversationId:9,version:1}],['version:1',{
  attempt:1,createdAt:'2026-01-01T00:00:00Z',version:1,status:'completed',deck:{title:'not-for-operator',slides:[{title:'internal'}]},
  files:{pptx:11,source:12,previews:[13]}}]];

// Fixture-only seeding and inspection via the local DO binding. No such endpoints in the private build.
const harness=`
export {AgentTransferV1} from './controllers/agent-private-relay.js';
import {AgentImageTaskObject,AgentPresentationTaskObject} from './controllers/agent-task-transfer-object.js';
function fixture(Base){return class extends Base {
  constructor(state,env){super(state,env);this.storage=state.storage;}
  async fetch(req){
    if(req.url==='https://fixture/seed') {
      for(const [key,value] of await req.json()) await this.storage.put(key,value);
      return new Response(null);
    }
    if(req.url==='https://fixture/count') return Response.json((await this.storage.list()).size);
    return super.fetch(req);
  }
}}
export const Image=fixture(AgentImageTaskObject),Presentation=fixture(AgentPresentationTaskObject);
export default {fetch(){return new Response(null,{status:404});}};`;

async function setup(t,wrongKey=false) {
  const wr=createRequire(createRequire(import.meta.url).resolve('wrangler'));
  const {build}=wr('esbuild'),{Miniflare}=wr('miniflare');
  const bundle=await build({stdin:{contents:harness,resolveDir:fileURLToPath(new URL('../.test-build/',import.meta.url))},
    bundle:true,external:['cloudflare:workers'],format:'esm',platform:'browser',write:false});
  const manifest=contents=>({mainModule:'worker.js',modules:{'worker.js':{type:'esm',contents}}});
  const until=Date.now()+180000,secret=key(),auth=[key(),key()];
  const roles=['source','destination'];
  const config={compatibilityDate:'2026-10-10'};
  const text=value=>({type:'text',value});
  const runtime=new Miniflare({logRequests:false,telemetry:{enabled:false},workers:[
    {config:{...config,name:'operator',manifest:manifest('export default {};'),env:Object.fromEntries(roles.map(worker=>
      [worker,{type:'worker',worker,exportName:'AgentTransferV1'}]))}},
    ...roles.map((name,i)=>({config:{...config,name,manifest:manifest(bundle.outputFiles[0].text),
      env:{DB:{type:'d1',id:name},AGENT_CUTOVER_MODE:text('frozen'),AGENT_TRANSFER_ROLE:text(name),
        AGENT_TRANSFER_AUTH:text(auth[i]),AGENT_TRANSFER_EPOCH:text(epoch),AGENT_TRANSFER_KEY:text(i && wrongKey ? key() : secret),AGENT_TRANSFER_UNTIL:text(String(until)),
        IMAGE_TASKS:{type:'durable-object',worker:name,exportName:'Image'},
        PRESENTATION_TASKS:{type:'durable-object',worker:name,exportName:'Presentation'}},
      exports:{Image:{type:'durable-object',storage:'sqlite'},Presentation:{type:'durable-object',storage:'sqlite'},AgentTransferV1:{type:'worker'}}}}))
  ]});
  t.after(()=>runtime.dispose());
  const bindings=await runtime.getBindings('operator');
  const options={epoch,until};
  const ids={},objects={};
  for (const [i,side] of roles.entries()) {
    options[side]={auth:auth[i],binding:bindings[side]};
    const db=await runtime.getD1Database('DB',side);
    for (const statement of ['CREATE TABLE agent_conversation(id INTEGER PRIMARY KEY,user_id INTEGER,run_version INTEGER,status TEXT)',
      'CREATE TABLE agent_attachment(id INTEGER PRIMARY KEY,user_id INTEGER)',"INSERT INTO agent_conversation VALUES(9,7,2,'ready')",
      'INSERT INTO agent_attachment VALUES(11,7),(12,7),(13,7)']) await db.prepare(statement).run();
    ids[side]={};objects[side]={};
    for(const [index,kind] of kinds.entries()) {
      const ns=await runtime.getDurableObjectNamespace(kind,side);
      const id=ns.idFromName(names[index]);
      ids[side][kind]=id.toString();
      objects[side][kind]=async(path,body)=>ns.get(ns.idFromName(names[index])).fetch('https://fixture/'+path,{method:'POST',body});
      if (!i) assert.equal((await objects[side][kind]('seed',JSON.stringify(index?deck:tasks))).status,200);
    }
  }
  const inventory=async side=>{
    const queue={consumers:0,messages:0,bytes:0,empty:true};
    const result={mode:'frozen',schedulerOff:true,lateWork:false,queues:{runs:queue,'runs-dlq':queue},objects:{}};
    for(const [index,kind] of kinds.entries()) {
      const count=await (await objects[side][kind]('count')).json();
      const rows=count?[{id:ids[side][kind],hasStoredData:true}]:[];
      const ns=(side==='source'?'1':'2')+String(index).repeat(31);
      result.objects[kind]=await collectNamespace(ns,async()=>({success:true,result:rows,result_info:{count:rows.length,cursors:{after:null}}}));
    }
    return result;
  };
  options.inspect=async()=>({epoch,until,reconciled:true,neverActivated:true,d1Parity:true,
    source:await inventory('source'),destination:await inventory('destination')});
  return {options,ids,objects,runtime};
}

test('workerd: isolated named bindings transfer authenticated encrypted snapshots between two independent workers',async t=>{
  const {options,ids,objects,runtime}=await setup(t);
  const {source,destination}=options;
  const kind=kinds[0],id=ids.source[kind];
  assert.notEqual(id,ids.destination[kind]);
  const copy=overrides=>transferWithPrivateRelays({...options,...overrides});
  const denied=/unverified/;
  for(const bad of [{source:{...source,auth:key()}},{destination:{...destination,auth:key()}},
    {epoch:epoch+'-other'},{until:options.until-1},{source:destination,destination:source}]) await assert.rejects(verifyPrivateRelays({...options,...bad}),denied);
  const nested=(side,transform)=>({...side,binding:{fetch:req=>side.binding.fetch(/\/(snapshot|restore)$/.test(req.url)?transform(req):req)}});
  await assert.rejects(copy({source:nested(source,r=>{r.headers.set('x-task-kind',kinds[1]);return r;})}),denied);
  await assert.rejects(copy({destination:nested(destination,r=>new Request('https://agent-transfer.internal/v1/verify',r))}),denied);
  for(const size of ['1','999999999','100']) {
    await assert.rejects(copy({destination:nested(destination,r=>{r.headers.set('x-task-size',size);return r;})}),denied);
  }
  await assert.rejects(copy({destination:{...destination,binding:{async fetch(req){
    if(req.url.endsWith('/confirm')) return destination.binding.fetch(req);
    const bytes=new Uint8Array(await req.arrayBuffer());
    bytes[15]^=1;
    return destination.binding.fetch(new Request(req.url,{headers:req.headers,method:'POST',body:bytes}));
  }}}}),denied);
  await verifyPrivateRelays(options);
  const ordinary=await runtime.getWorker('source');
  assert.equal((await ordinary.fetch('https://agent-transfer.internal/v1/snapshot',{method:'POST'})).status,404);
  assert.equal(await (await objects.destination[kind]('count')).json(),0);
  const received=[];
  const intercept={...destination,binding:{async fetch(req){
    const bytes=Buffer.from(await req.clone().arrayBuffer());
    if(!req.url.endsWith('/confirm')) received.push(bytes);
    return destination.binding.fetch(req);
  }}};
  const proof=await transferWithPrivateRelays({...options,destination:intercept});
  assert.equal(received.length,4);
  assert.ok(received.every(b=>!b.includes('not-for-operator')));
  assert.notDeepEqual(received[0],received[2]);
  for(const k of kinds) assert.deepEqual(proof.summary[k],{installed:1,unchanged:0,verified:1});
  const again=await transferWithPrivateRelays({...options,resume:true});
  assert.equal(again.digest,proof.digest);
  for(const k of kinds) assert.deepEqual(again.summary[k],{installed:0,unchanged:1,verified:1});
  assert.ok(!JSON.stringify(proof).includes(id));
});

test('an elapsed window rolls back the in-flight object transaction, never leaving a partial target',async t=>{
  let now=1;
  t.mock.method(Date,'now',()=>now);
  let committed=false;
  const store=new DurableTaskTransferMapper({async transaction(fn){
    const current=new Map();
    await fn({async getAlarm(){return null;},async list(){return current;},async put(k,v){current.set(k,v);now=3;}});
    committed=true;
  }},2);
  await assert.rejects(store.install(new Map(tasks),()=>true),/mismatch/);
  assert.equal(committed,false);
});

test('private binding has no import path from the deployable Agent or the frozen default handler',async()=>{
  const wr=createRequire(createRequire(import.meta.url).resolve('wrangler'));
  const {build}=wr('esbuild');
  const result=await build({entryPoints:['index.ts','task-transfer-entry.ts','task-transfer-private.ts'],
    absWorkingDir:fileURLToPath(new URL('../src/',import.meta.url)),outdir:'unused',loader:{'.ttf':'binary'},
    bundle:true,external:['cloudflare:workers'],format:'esm',platform:'browser',write:false,metafile:true});
  for(const [name,output] of Object.entries(result.metafile.outputs)) {
    const named=name.endsWith('/task-transfer-private.js');
    assert.equal(output.exports.includes('AgentTransferV1'),named);
    assert.equal(Object.keys(output.inputs).some(i=>i.endsWith('agent-private-relay.ts')),named);
    if (!named) assert.ok(!output.imports.some(i=>i.path==='cloudflare:workers'));
  }
  assert.equal(Object.keys(result.metafile.outputs).length,3);
});

test('two individually valid authorizations cannot move data under different encryption keys',async t=>{
  const {options,objects}=await setup(t,true);
  let snapshots=0;
  const {source}=options;
  const guarded={...options,source:{...source,binding:{fetch(req){
    if(req.url.endsWith('/snapshot')) snapshots++;
    return source.binding.fetch(req);
  }}}};
  await assert.rejects(verifyPrivateRelays(guarded),/unverified/);
  await assert.rejects(transferWithPrivateRelays(guarded),/unverified/);
  assert.equal(snapshots,0);
  for(const k of kinds) assert.equal(await (await objects.destination[k]('count')).json(),0);
});

test('account-pinned Wrangler adapter: independent bindings, transient config and stop on release drift',async t=>{
  const {options}=await setup(t);
  const opened=[],closed=[],files=[],configurations=[];
  const roles=['source','destination'];
  const pins=Object.fromEntries(roles.map(role=>[role,{account:randomBytes(16).toString('hex'),version:randomUUID()}]));
  let drift=false;
  const inspect=async()=>{
    const state=await options.inspect();
    for(const role of roles) Object.assign(state[role],pins[role],{service:'dinqor-agent',role,percentage:100});
    if (drift) state.destination.version=randomUUID();
    return state;
  };
  const open=async opts=>{
    files.push(opts.configPath);
    const config=JSON.parse(await readFile(opts.configPath,'utf8'));
    const role=roles.find(r=>pins[r].account===config.account_id);
    configurations.push({config,opts});
    opened.push(role);
    return {env:{RELAY:options[role].binding},async dispose(){closed.push(role);}};
  };
  const request={epoch,until:options.until,inspect,mode:'probe',
    source:{...pins.source,auth:options.source.auth},destination:{...pins.destination,auth:options.destination.auth}};
  await assert.rejects(runPrivateRelay({...request,destination:request.source},open),/incomplete/);
  assert.equal(opened.length,0);
  assert.deepEqual(await runPrivateRelay(request,open),{verified:true});
  assert.deepEqual(opened,roles);
  let calls=0;
  const unavailable=async opts=>{
    const p=await open(opts);
    p.env.RELAY={async fetch(){calls++;return new Response('provider-only-diagnostic',{status:500});}};
    return p;
  };
  await assert.rejects(runPrivateRelay({...request,mode:'transfer'},unavailable),{
    message:'Private relay connection or evidence incomplete; do not switch writers',
  });
  assert.equal(calls,1);
  assert.deepEqual(opened,closed);
  const breakAfterOpening=async opts=>{const p=await open(opts);drift=true;return p;};
  await assert.rejects(runPrivateRelay({...request,mode:'transfer'},breakAfterOpening),/incomplete/);
  drift=false;
  assert.equal((await inspect()).destination.objects.IMAGE_TASKS.summary.stored,0);
  const proof=await runPrivateRelay({...request,mode:'transfer'},open);
  for(const k of kinds) assert.deepEqual(proof.summary[k],{installed:1,unchanged:0,verified:1});
  assert.deepEqual(opened,closed);
  for (const {config,opts} of configurations) {
    assert.deepEqual(config.services,[{binding:'RELAY',service:'dinqor-agent',entrypoint:'AgentTransferV1',remote:true}]);
    assert.equal(config.workers_dev,false);
    assert.equal(config.preview_urls,false);
    assert.equal(opts.persist,false);
    assert.deepEqual(opts.envFiles,[]);
    assert.equal(opts.remoteBindings,true);
    for(const role of roles) assert.ok(!JSON.stringify(config).includes(request[role].auth));
  }
  for (const path of files) await assert.rejects(stat(path),{code:'ENOENT'});
});
