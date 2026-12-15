import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
import {AgentTaskCapsule, AgentTaskTransferService} from '../.test-build/services/agent-task-transfer-service.js';
import {AgentTaskTransferObject} from '../.test-build/controllers/agent-task-transfer-object.js';
import {DurableTaskTransferMapper} from '../.test-build/mappers/agent-task-transfer-mapper.js';
import worker from '../.test-build/task-transfer-entry.js';

const fixtureKey=()=>randomBytes(32).toString('base64');
const epoch='fixture-transfer-epoch';
const request=action=>new Request(`https://task-transfer.internal/v1/${action}`,{method:'POST'});

test('transfer capabilities require a frozen role, run key, private DO path and bounded lifetime',async()=>{
  const valid={AGENT_CUTOVER_MODE:'frozen',AGENT_TRANSFER_ROLE:'source',AGENT_TRANSFER_EPOCH:epoch,
    AGENT_TRANSFER_KEY:fixtureKey(),AGENT_TRANSFER_UNTIL:String(Date.now()+120000)};
  for (const disabled of [{AGENT_CUTOVER_MODE:'drain'},{AGENT_TRANSFER_ROLE:'destination'},
      {AGENT_TRANSFER_UNTIL:'0'},{AGENT_TRANSFER_UNTIL:String(Date.now()+7200000)},{AGENT_TRANSFER_KEY:''}]) {
    const object=new AgentTaskTransferObject({},{...valid,...disabled},{},'image');
    assert.equal((await object.fetch(request('snapshot'))).status,403);
  }
  const object=new AgentTaskTransferObject({},valid,{},'image');
  assert.equal((await object.fetch(new Request('https://presentation/v1/snapshot',{method:'POST'}))).status,403);
  // A normal service caller cannot use a DO operation via the Worker, even in the transfer build.
  for (const action of ['snapshot','restore']) {
    const req=request(action);
    req.headers.set('x-dinqor-service-token','fixture');
    assert.equal((await worker.fetch(req,{INTERNAL_SERVICE_TOKEN:'fixture'},{})).status,503);
  }
});

test('capsules reject wrong epochs, keys and tampering; an interrupted installation rolls back',async()=>{
  const secret=fixtureKey(),codec=await AgentTaskCapsule.create(epoch,secret);
  const job={userId:7,conversationId:9,version:1,id:'a'.repeat(32)};
  const entries=new Map([['job',job],['version:1',{version:1,attempt:1,status:'cancelled',
    deck:{title:'private synthetic deck',slides:[{title:'original'}]},createdAt:new Date().toISOString(),error:undefined}]]);
  const source=new AgentTaskTransferService({read:async()=>entries},{verify:async()=>true},codec);
  const first=await source.snapshot(),second=await source.snapshot();
  assert.notDeepEqual(first.body,second.body);
  assert.equal(first.digest,second.digest);
  assert.equal(Buffer.from(first.body).includes('private synthetic deck'),false);
  for (const wrong of [await AgentTaskCapsule.create(epoch+'2',secret),await AgentTaskCapsule.create(epoch,fixtureKey())])
    await assert.rejects(wrong.open(first.body.buffer),/mismatch/);
  const damaged=first.body.slice(); damaged[15]^=1;
  await assert.rejects(codec.open(damaged.buffer),/mismatch/);
  let stored=new Map(),interrupted=true;
  const adapter=new DurableTaskTransferMapper({async transaction(fn){
    const local=new Map(stored);
    const result=await fn({getAlarm:async()=>null,list:async()=>new Map(local),async put(key,value){
      if (interrupted && local.size) throw Error('interrupted');
      local.set(key,value);
    }});
    stored=local;
    return result;
  }});
  const target=new AgentTaskTransferService(adapter,{verify:async()=>true},codec);
  await assert.rejects(target.restore(first.body.buffer),/interrupted/);
  assert.equal(stored.size,0);
  interrupted=false;
  assert.deepEqual(await target.restore(first.body.buffer),{outcome:'installed',digest:first.digest});
  assert.deepEqual(await target.restore(second.body.buffer),{outcome:'unchanged',digest:first.digest});
  stored.set('request:unexpected','receipt');
  await assert.rejects(target.restore(first.body.buffer),/mismatch/);
  assert.equal(stored.get('request:unexpected'),'receipt');
});

// Fixture operations exist only inside this in-memory workerd bundle, never in the migration build.
const harness=`
import {AgentImageTaskObject,AgentPresentationTaskObject} from './controllers/agent-task-transfer-object.js';
import {AgentTaskCapsule} from './services/agent-task-transfer-service.js';
import {deliverTaskCapsule,readSourceCapsule} from './mappers/durable-task-relay.js';
class Fixture {
  constructor(state,env,source) {this.state=state; this.env=env; this.source=source;}
  async fetch(req){
    const {state,env,source}=this;
    const path=new URL(req.url).pathname;
    if (path==='/seed') {
      const {entries,alarm}=await req.json();
      for (const [key,value] of entries) await state.storage.put(key,value);
      if (alarm) await state.storage.setAlarm(Date.now()+3600000);
      return new Response(null);
    }
    if (path==='/inspect') return Response.json({keys:[...(await state.storage.list()).keys()],alarm:await state.storage.getAlarm()});
    const ns=source?env.LEFT:env.RIGHT;
    const ObjectType=state.id.toString()===ns.idFromName('image-9-2-call').toString()||req.headers.get('kind')==='image'?AgentImageTaskObject:AgentPresentationTaskObject;
    const object=new ObjectType(state,{DB:source?env.SOURCE:env.DEST,IMAGE_TASKS:ns,PRESENTATION_TASKS:ns,
      AGENT_CUTOVER_MODE:'frozen',AGENT_TRANSFER_ROLE:source?'source':'destination',AGENT_TRANSFER_KEY:env.KEY,
      AGENT_TRANSFER_EPOCH:'fixture-transfer-epoch',AGENT_TRANSFER_UNTIL:String(Date.now()+60000)});
    return object.fetch(req);
  }
  async alarm(){throw Error('fixture alarm fired');}
}
export class Source extends Fixture {constructor(state,env){super(state,env,true);}}
export class Target extends Fixture {constructor(state,env){super(state,env,false);}}
export default {async fetch(req,env){
  const url=new URL(req.url),ns=url.searchParams.get('side')==='source'?env.LEFT:env.RIGHT;
  let name=url.searchParams.get('name');
  let path=url.pathname;
  const body=await req.arrayBuffer();
  if (path==='/relay') {
    const codec=await AgentTaskCapsule.create('fixture-transfer-epoch',env.KEY);
    try {
      const kind=name.startsWith('image-')?'IMAGE_TASKS':'PRESENTATION_TASKS';
      const capsule=await readSourceCapsule(env.LEFT,env.LEFT.idFromName(name).toString());
      const mode=req.headers.get('mode');
      if (mode==='wrong-digest') capsule.digest='0'.repeat(64);
      const result=await deliverTaskCapsule(env.RIGHT,mode==='wrong-kind'?(kind==='IMAGE_TASKS'?'PRESENTATION_TASKS':'IMAGE_TASKS'):kind,
        codec,capsule,mode==='verify'?'verify':'restore');
      if (result.targetId!==env.RIGHT.idFromName(name).toString()) throw Error('target mismatch');
      return Response.json({digest:result.digest,outcome:result.outcome});
    } catch { return new Response(null,{status:409}); }
  }
  return ns.get(ns.idFromName(name)).fetch('https://task-transfer.internal'+path,{method:'POST',body,
    headers:{kind:name.startsWith('image-')?'image':'presentation','content-type':'application/octet-stream'}});
}};`;

test('workerd: two SQLite DO namespaces and two D1s enforce task IDs, file ownership, alarms, atomic retries and read-back',async t=>{
  const require=createRequire(import.meta.url),wr=createRequire(require.resolve('wrangler'));
  const {build}=wr('esbuild'),{Miniflare}=wr('miniflare');
  const bundled=await build({stdin:{contents:harness,resolveDir:fileURLToPath(new URL('../.test-build/',import.meta.url))},
    bundle:true,format:'esm',platform:'browser',write:false});
  const name='task-move-test';
  const runtime=new Miniflare({workers:[{config:{name,compatibilityDate:'2026-10-10',
    manifest:{mainModule:'worker.js',modules:{'worker.js':{type:'esm',contents:bundled.outputFiles[0].text}}},
    env:{SOURCE:{type:'d1',id:'source'},DEST:{type:'d1',id:'dest'},KEY:{type:'text',value:fixtureKey()},
      LEFT:{type:'durable-object',worker:name,exportName:'Source'},RIGHT:{type:'durable-object',worker:name,exportName:'Target'}},
    exports:{Source:{type:'durable-object',storage:'sqlite'},Target:{type:'durable-object',storage:'sqlite'}}}}],
    logRequests:false,telemetry:{enabled:false}});
  t.after(()=>runtime.dispose());
  const source=await runtime.getD1Database('SOURCE'),dest=await runtime.getD1Database('DEST');
  for (const db of [source,dest]) {
    await db.prepare('CREATE TABLE agent_conversation(id INTEGER PRIMARY KEY,user_id INTEGER,run_version INTEGER,status TEXT)').run();
    await db.prepare('CREATE TABLE agent_attachment(id INTEGER PRIMARY KEY,user_id INTEGER)').run();
    await db.prepare("INSERT INTO agent_conversation VALUES(9,7,2,'ready')").run();
    await db.prepare('INSERT INTO agent_attachment VALUES(11,7),(12,7),(13,7)').run();
  }
  const call=(side,name,path,body='')=>runtime.dispatchFetch('http://test/'+path+'?'+new URLSearchParams({side,name}),{method:'POST',body});
  const id='a'.repeat(32),ppt='presentation:'+id,image='image-9-2-call';
  const row={attempt:1,createdAt:new Date().toISOString(),deck:{title:'slides',slides:[{title:'first'}]}};
  const receipt=JSON.stringify({action:'revise',input:{id,userId:7,requestId:'fixture-call',expectedVersion:1}});
  const deck=[['job',{userId:7,conversationId:9,id,version:2}],['version:1',{...row,version:1,status:'completed',files:{pptx:11,source:12,previews:[13]}}],
    ['version:2',{...row,version:2,status:'cancelled'}],['request:fixture-call',receipt]];
  const picture=[['task',{done:true,started:false,userId:7,conversationId:9,runVersion:2,invocationId:'call',args:{}}]];
  for (const [name,entries] of [[ppt,deck],[image,picture]]) {
    assert.equal((await call('source',name,'seed',JSON.stringify({entries}))).status,200);
    const snapshot=await call('source',name,'v1/snapshot');
    assert.equal(snapshot.status,200);
    const body=await snapshot.arrayBuffer(),digest=snapshot.headers.get('x-agent-task-sha256');
    assert.match(digest,/^[a-f0-9]{64}$/);
    assert.equal((await call('target',name+'-wrong','v1/restore',body)).status,409);
    if (name===ppt) {
      await dest.prepare('UPDATE agent_attachment SET user_id=8 WHERE id=13').run();
      assert.equal((await call('target',name,'v1/restore',body)).status,409);
      await dest.prepare('UPDATE agent_attachment SET user_id=7 WHERE id=13').run();
    }
    assert.deepEqual(await (await call('target',name,'inspect')).json(),{keys:[],alarm:null});
    const relay=mode=>runtime.dispatchFetch('http://test/relay?'+new URLSearchParams({name}),{method:'POST',headers:{mode}});
    for(const mode of ['verify','wrong-kind','wrong-digest']) assert.equal((await relay(mode)).status,409);
    assert.deepEqual(await (await call('target',name,'inspect')).json(),{keys:[],alarm:null});
    const copies=await Promise.all([relay('restore'),relay('restore')]);
    assert.deepEqual(copies.map(r=>r.status),[200,200]);
    const copiesJson=await Promise.all(copies.map(r=>r.json()));
    assert.deepEqual(copiesJson.map(r=>r.outcome).sort(),['installed','unchanged']);
    assert.ok(copiesJson.every(r=>r.digest===digest));
    assert.deepEqual(await (await relay('verify')).json(),{outcome:'verified',digest});
    assert.deepEqual(await (await call('target',name,'inspect')).json(),{keys:entries.map(([k])=>k).sort(),alarm:null});
    // An independently valid, but divergent, snapshot cannot replace a completed install.
    const changed=structuredClone(entries);
    changed[0][1].metadata='different';
    await call('source',name,'seed',JSON.stringify({entries:changed}));
    const conflict=await call('source',name,'v1/snapshot');
    assert.equal(conflict.status,200);
    assert.equal((await call('target',name,'v1/restore',await conflict.arrayBuffer())).status,409);
    assert.equal((await relay('verify')).status,409);
    assert.deepEqual(await (await call('target',name,'v1/verify',body)).json(),{outcome:'verified',digest});
    await call('source',name,'seed',JSON.stringify({entries:[],alarm:true}));
    assert.equal((await call('source',name,'v1/snapshot')).status,409);
  }
});
