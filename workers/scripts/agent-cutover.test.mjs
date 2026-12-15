import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPreWriteRollback, emptyReplica, manifest, rehearse, requireDrained } from './agent-cutover.mjs';
import { rehearseTasks, taskDigest } from './agent-task-rehearsal.mjs';
import { AgentImageTaskService } from '../services/agent/.test-build/services/agent-image-task-service.js';
import { AgentPresentationTaskService } from '../services/agent/.test-build/services/agent-presentation-task-service.js';
import { collectNamespace, inspectAgentStorage, queueObservation, requireSameInventory } from './agent-object-inventory.mjs';
import {transferFrozenTasks} from './agent-task-relay.mjs';

function fixture(t) {
  const db=emptyReplica();
  t.after(()=>db.close());
  db.exec(`INSERT INTO agent_conversation(id,user_id,title,run_version) VALUES(7,12,'测试',2),(90,12,'gap',1);
    DELETE FROM agent_conversation WHERE id=90;
    INSERT INTO agent_event(conversation_id,run_version,event_type,data_content) VALUES(7,1,'done','{}');
    INSERT INTO agent_turn(conversation_id,run_version,claim_id,client_turn_id) VALUES(7,2,'b','second'),(7,1,'a','first');
    INSERT INTO agent_model_charge(model_call_id,charge_json,delivered_at) VALUES('1','{}',CURRENT_TIMESTAMP);
    INSERT INTO admin_runtime_settings VALUES(1,1,'fixture',CURRENT_TIMESTAMP,1,'[]');
    UPDATE admin_runtime_settings SET revision=2;
    INSERT INTO agent_tool_invocation(conversation_id,run_version,invocation_id,tool_name,arguments_json,status)
      VALUES(7,2,'tool','demo','{}','SUCCEEDED');
    INSERT INTO agent_approval(user_id,conversation_id,run_version,invocation_id,tool_name,request_fingerprint,summary_json,status)
      VALUES(12,7,2,'tool','demo','fingerprint','{}','APPROVED');`);
  return db;
}
const evidence={bothFrozen:true,queueDrained:true,newWriterEverEnabled:false,sideEffects:0,tasksVerified:true};
test('replay preserves sequence gaps, settings audit, triggers, charge and turn identities',t=>{
  const source=fixture(t);
  const {destination:db,baseline}=rehearse(source);
  t.after(()=>db.close());
  assert.deepEqual(manifest(db),baseline);
  assert.equal(baseline.counts.d1_migrations,33);
  assert.equal(baseline.counts.admin_runtime_settings_audit,2);
  checkPreWriteRollback(source,db,baseline,evidence);
  assert.throws(()=>db.exec("INSERT INTO agent_turn(conversation_id,run_version,claim_id,client_turn_id) VALUES(7,3,'c','first')"),/UNIQUE/);
  assert.throws(()=>db.exec("INSERT INTO agent_model_charge(model_call_id,charge_json) VALUES('1','{}')"),/UNIQUE/);
  db.exec('UPDATE admin_runtime_settings SET revision=3');
  assert.equal(manifest(db).counts.admin_runtime_settings_audit,3);
  assert.equal(db.prepare("INSERT INTO agent_conversation(user_id,title) VALUES(12,'next')").run().lastInsertRowid,91);
  assert.throws(()=>checkPreWriteRollback(source,db,baseline,evidence),/reconcile/);
  assert.deepEqual(manifest(source),baseline);
});

test('no automatic rollback after activation, external effects, same-count edits, schema or high-water drift',t=>{
  const source=fixture(t);
  const {destination:db,baseline}=rehearse(source);
  t.after(()=>db.close());
  for (const change of [{bothFrozen:false},{queueDrained:false},{tasksVerified:false},{newWriterEverEnabled:true},{sideEffects:1}])
    assert.throws(()=>checkPreWriteRollback(source,db,baseline,{...evidence,...change}),/reconcile/);
  for (const sql of ["UPDATE agent_event SET data_content='changed'","UPDATE sqlite_sequence SET seq=7 WHERE name='agent_conversation'",
    'DROP TRIGGER agent_turn_retire',"UPDATE admin_runtime_settings SET encrypted_values='changed',revision=3"]) {
    db.exec(`BEGIN; ${sql}`);
    assert.throws(()=>checkPreWriteRollback(source,db,baseline,evidence),/reconcile/);
    db.exec('ROLLBACK');
  }
  source.exec("UPDATE agent_conversation SET title='changed'");
  assert.throws(()=>checkPreWriteRollback(source,db,baseline,evidence),/reconcile/);
});

test('missing evidence, incomplete migration, empty store, active work, unknown side effects and pending settlements block',t=>{
  const db=fixture(t);
  const empty=emptyReplica(); t.after(()=>empty.close());
  assert.throws(()=>manifest(empty),/Empty source/);
  for (const value of [null,{error:7500},{open_runs:0}]) assert.throws(()=>requireDrained(value),/unavailable/);
  for (const [sql,reason] of [
    ["UPDATE agent_conversation SET status='running',run_lease_owner='worker'",/open_runs/],
    ["UPDATE agent_turn SET dispatch_json='{}'",/pending_turns/],
    ["UPDATE agent_turn SET batch_json='{}'",/pending_turns/],
    ["UPDATE agent_approval SET status='PENDING'",/pending_approvals/],
    ["UPDATE agent_tool_invocation SET status='UNKNOWN'",/unsettled_tools/],
    ["UPDATE agent_tool_invocation SET status='RUNNING'",/unsettled_tools/],
    ['UPDATE agent_model_charge SET delivered_at=NULL',/pending_charges/],
    ["INSERT INTO agent_plugin_oauth_state(state_hash,user_id,plugin_key,capabilities_json,code_verifier_encrypted,expires_at) VALUES('x',12,'demo','[]','fixture','2099-01-01')",/open_oauth/],
    ["DELETE FROM d1_migrations WHERE id=33",/history/],
    ["UPDATE d1_migrations SET name='unexpected' WHERE id=31",/history/],
  ]) {
    db.exec(`BEGIN; ${sql}`);
    assert.throws(()=>manifest(db),reason);
    db.exec('ROLLBACK');
  }
  db.exec('DROP TRIGGER agent_turn_retire');
  assert.throws(()=>rehearse(db),/Schema drift/);
});

function storage(obj) {
  return {
    async get(k){return structuredClone(obj.entries.get(k));},
    async put(k,v){obj.entries.set(k,structuredClone(v));},
    async setAlarm(time){obj.alarm=time;}, async deleteAlarm(){obj.alarm=null;},
  };
}
test('two PPT versions, owned files, opaque receipts and completed image survive; replay schedules nothing',async t=>{
  const db=fixture(t);
  const id='a'.repeat(32), name='presentation:'+id, image='image-7-2-call';
  const ppt={entries:new Map(),alarm:null};
  const attachments={
    async upload(userId,file){
      const result=db.prepare('INSERT INTO agent_attachment(user_id,object_key,name,content_type,size_bytes) VALUES(?,?,?,?,?)')
        .run(userId,file.name,file.name,file.type,file.size);
      return {id:result.lastInsertRowid};
    },
    async resolveOwned(userId,ids){return ids.map(id=>({id,userId}));},
  };
  const bytes=new Uint8Array([1]);
  const renderer={async render(){return {pptx:bytes,source:bytes,previews:[bytes]};}};
  const service=new AgentPresentationTaskService(storage(ppt),renderer,attachments);
  await service.start({id,userId:12,conversationId:7,deck:{title:'deck',slides:[{title:'old'}]}});
  await service.alarm();
  const revision={id,userId:12,requestId:'fixture-revise',expectedVersion:1,slideIndex:0,slide:{title:'new'}};
  await service.mutate(12,'revise',revision);
  await service.alarm();
  const task={userId:12,conversationId:7,runVersion:2,invocationId:'call',args:{}};
  const completed={entries:new Map([['task',{...task,started:false,done:true}]]),alarm:null};
  const source=new Map([[name,ppt],[image,completed]]);
  const inventory=[{name,userId:12,conversationId:7,keyCount:4},{name:image,userId:12,conversationId:7,keyCount:1}];
  const {destination}=rehearse(db); t.after(()=>destination.close());
  const target=rehearseTasks(db,destination,inventory,source,new Map());
  assert.equal(rehearseTasks(db,destination,inventory,source,target),target);
  const restored=new AgentPresentationTaskService(storage(target.get(name)),{},attachments);
  assert.equal((await restored.view(12,1)).deck.slides[0].title,'old');
  assert.equal((await restored.view(12)).deck.slides[0].title,'new');
  await assert.rejects(restored.view(13),{status:404});
  await restored.mutate(12,'revise',revision);
  await assert.rejects(restored.mutate(12,'revise',{...revision,slideIndex:1}),{status:409});
  await new AgentImageTaskService(storage(target.get(image)),{},{}).start(task);
  assert.equal(taskDigest(destination,inventory,target),taskDigest(db,inventory,source));
  for (const mutate of [
    m=>m.delete(image),m=>m.get(image).alarm=1,m=>m.get(image).entries.get('task').done=false,
    m=>m.get(name).entries.get('job').userId=13,m=>m.get(name).entries.get('version:1').status='uploading',
    m=>m.get(name).entries.delete('request:fixture-revise'),m=>m.get(name).entries.delete('version:1'),
    m=>m.get(name).entries.get('version:2').deck.title='edited',
  ]) {
    const changed=structuredClone(target); mutate(changed);
    assert.throws(()=>rehearseTasks(db,destination,inventory,source,changed),/mismatch/);
  }
  destination.exec('UPDATE agent_attachment SET user_id=13 WHERE id=1');
  assert.throws(()=>taskDigest(destination,inventory,target),/mismatch/);
});

// Generate a complete Wrangler-shaped export of the small synthetic fixture only.
function fixtureExport(db) {
  const lines=['PRAGMA defer_foreign_keys=TRUE;'];
  const objects=db.prepare("SELECT name,type,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY name").all();
  // Normalize schema line endings only. Quoted message data must retain CRLF exactly.
  for (const obj of objects) obj.sql=obj.sql.replaceAll('\r\n','\n');
  const tables=objects.filter(o=>o.type==='table');
  for (const table of tables) lines.push(table.sql.replace('CREATE TABLE d1_migrations(',
    'CREATE TABLE IF NOT EXISTS "d1_migrations"(\n\t\t')+';');
  for (const {name} of [...tables,{name:'sqlite_sequence'}]) {
    if (name==='sqlite_sequence') lines.push('DELETE FROM sqlite_sequence;');
    const fields=db.prepare(`PRAGMA table_info("${name}")`).all().map(c=>`"${c.name}"`);
    const quoted=fields.map(f=>`quote(${f})`).join(',');
    for (const row of db.prepare(`SELECT ${quoted} FROM "${name}"`).all()) {
      lines.push(`INSERT INTO "${name}" (${fields.join(',')}) VALUES(${Object.values(row).join(',')});`);
    }
  }
  for (const obj of objects.filter(o=>o.type!=='table')) lines.push(obj.sql+';');
  return Buffer.from(lines.join('\n'));
}

test('D1 SQL archive replays with exact migration history, sequence gaps, audit and typed row parity',async t=>{
  const { verifyAgentExport, verifyAgentRestore }=await import('./agent-d1-export.mjs');
  const db=fixture(t);
  db.prepare('UPDATE agent_conversation SET title=?').run("fixture; '你好'\nUTF-8 🧪");
  const bytes=fixtureExport(db);
  const proof=verifyAgentExport(bytes);
  assert.equal(proof.digest,manifest(db).digest);
  const escaped=Buffer.from(bytes.toString().replace("'fixture; ''你好''\nUTF-8 🧪'",
    String.raw`replace('fixture; ''你好''\nUTF-8 🧪','\n',char(10))`));
  assert.notDeepEqual(escaped,bytes);
  assert.deepEqual(verifyAgentRestore(bytes,escaped,proof.archiveHash),proof);
  assert.equal(proof.counts.admin_runtime_settings_audit,2);
  const equivalent=Buffer.concat([bytes,Buffer.from('\n')]);
  assert.deepEqual(verifyAgentRestore(bytes,equivalent,proof.archiveHash),proof);
  assert.throws(()=>verifyAgentRestore(equivalent,bytes,proof.archiveHash),/archive changed/);
  for (const sql of ["UPDATE agent_conversation SET title='other'", "UPDATE sqlite_sequence SET seq=8 WHERE name='agent_conversation'",
    "UPDATE admin_runtime_settings_audit SET changed_keys='[1]'", "UPDATE d1_migrations SET applied_at='2025-01-01'"]) {
    db.exec(`BEGIN; ${sql}`);
    assert.throws(()=>verifyAgentRestore(bytes,fixtureExport(db),proof.archiveHash),/content mismatch/);
    db.exec('ROLLBACK');
  }
});

test('D1 verification fails closed on incomplete dumps, unexpected statements, invalid UTF-8 and unresolved business state',async t=>{
  const { verifyAgentExport }=await import('./agent-d1-export.mjs');
  const db=fixture(t),bytes=fixtureExport(db);
  for (const suffix of ["ATTACH ':memory:' AS unexpected;",'PRAGMA foreign_keys=OFF;', 'COMMIT;',
    "INSERT INTO agent_conversation(user_id,title) VALUES(12,random());", 'DELETE FROM agent_event;', 'UPDATE agent_conversation SET title=1;', 'CREATE TABLE extra(id);',
    'CREATE TEMP TABLE tmp(x);','\0;',Buffer.from([0xff,59])]) {
    assert.throws(()=>verifyAgentExport(Buffer.concat([bytes,Buffer.from(suffix)])),/rejected|drift/);
  }
  assert.throws(()=>verifyAgentExport(bytes.subarray(0,-1)),/rejected/);
  db.exec("UPDATE agent_tool_invocation SET status='UNKNOWN'");
  assert.throws(()=>verifyAgentExport(fixtureExport(db)),/unsettled_tools/);
});

test('independent frozen inventory catches missing rows, sequence drift and partial API results',async t=>{
  const { verifyAgentExport, agentInventorySql, requireInventory }=await import('./agent-d1-export.mjs');
  const db=fixture(t),proof=verifyAgentExport(fixtureExport(db));
  const read=()=>db.prepare(agentInventorySql()).get();
  const initial=read();
  assert.equal(Object.keys(initial).length,29);
  requireInventory(proof,initial);
  for (const invalid of [undefined,{}, {error:7500}, {...initial,agent_event:undefined}, {...initial,extra:0}])
    assert.throws(()=>requireInventory(proof,invalid),/inventory/);
  db.exec("UPDATE sqlite_sequence SET seq=91 WHERE name='agent_conversation'");
  assert.throws(()=>requireInventory(proof,read()),/inventory/);
  db.exec("UPDATE sqlite_sequence SET seq=90 WHERE name='agent_conversation'; DELETE FROM agent_event");
  assert.throws(()=>requireInventory(proof,read()),/inventory/);
});

const ns='a'.repeat(32), ns2='b'.repeat(32);
const id=n=>n.toString(16).padStart(64,'0');
const stored=n=>({id:id(n),hasStoredData:true});
const page=(result,cursor='')=>({success:true,result,result_info:{count:result.length,cursor}});
const bindings=[{type:'durable_object_namespace',name:'IMAGE_TASKS',class_name:'AgentImageTaskObject',namespace_id:ns},
  {type:'durable_object_namespace',name:'PRESENTATION_TASKS',class_name:'AgentPresentationTaskObject',namespace_id:ns2}];

test('read-only control plane follows short-page cursors and checks both worklists twice without disclosing IDs',async()=>{
  const limits=[],seen=[];
  const response=await inspectAgentStorage('dinqor-agent',bindings,async path=>{
    const url=new URL(path,'https://api.invalid');
    if (url.pathname==='/queues') return {success:true,result:[{queue_id:ns,queue_name:url.searchParams.get('name'),
      producers_total_count:1,consumers_total_count:1}]};
    if (url.pathname===`/queues/${ns}/metrics`) return {success:true,result:{backlog_count:0,backlog_bytes:0,oldest_message_timestamp_ms:0}};
    const name=url.pathname.split('/')[4];
    assert.equal(url.pathname,`/workers/durable_objects/namespaces/${name}/objects`);
    assert.ok([ns,ns2].includes(name));
    const size=Number(url.searchParams.get('limit')),offset=Number(url.searchParams.get('cursor')||0);
    if (!offset) limits.push(size);
    const n=name===ns?145:15;
    const rows=Array.from({length:Math.min(n-offset,size)},(_,i)=>stored(i+offset));
    seen.push(rows.length);
    return page(rows,rows.length?String(offset+rows.length):'');
  });
  assert.deepEqual(limits,[100,100,73,73]);
  assert.deepEqual(seen,[100,45,0,15,0,73,72,0,15,0]);
  assert.equal(response.objects.IMAGE_TASKS.summary.stored,145);
  assert.equal(response.objects.PRESENTATION_TASKS.summary.stored,15);
  assert.equal([...response.objects.IMAGE_TASKS.storedIds()].length,145);
  assert.equal(JSON.stringify(response).includes(id(42)),false);
  assert.equal(response.queues.runs.empty,true);
  await assert.rejects(inspectAgentStorage('dinqor-agent',[bindings[0],bindings[0]],()=>assert.fail()),/inventory/);
});

test('inventory never treats partial pages, unknown storage flags, duplicate IDs or listing drift as drained',async()=>{
  const read=async rows=>collectNamespace(ns,async(_,cursor)=>cursor?page([]):page(rows,'next'));
  for (const invalid of [null, {success:false}, {...page([]),errors:[{}]},page([stored(1)]),
      {...page([]),result_info:{count:0}}, {...page([]),result_info:{cursor:'',count:1}},
      page([{id:id(1)}],'a'),page([{id:'bad',hasStoredData:true}],'a'),page([],'cycle')])
    await assert.rejects(collectNamespace(ns,async()=>invalid),/inventory/);
  await assert.rejects(collectNamespace(ns,async(_,cursor)=>page([stored(cursor?2:1)],'cycle')),/inventory/);
  await assert.rejects(collectNamespace(ns,async(_,cursor)=>page([stored(1)],cursor?'another':'first')),/inventory/);
  const first=await read([stored(2),stored(1)]),second=await read([stored(1),stored(2)]);
  requireSameInventory(first,second);
  const changed=await read([stored(1),{...stored(2),hasStoredData:false}]);
  assert.deepEqual([...changed.storedIds()],[id(1)]);
  assert.throws(()=>requireSameInventory(first,changed),/inventory/);
  const replaced=await read([stored(1),stored(3)]);
  assert.throws(()=>requireSameInventory(first,replaced),/inventory/);
});

test('no queue messages are pulled: backlog requires all three explicit zero metrics',()=>{
  const q={producers_total_count:1,consumers_total_count:0};
  const metrics={backlog_count:0,backlog_bytes:0,oldest_message_timestamp_ms:0};
  for (const k of Object.keys(metrics)) {
    assert.equal(queueObservation(q,{...metrics,[k]:1}).empty,false);
    for (const v of [-1,undefined,null,'0']) assert.throws(()=>queueObservation(q,{...metrics,[k]:v}),/metadata/);
  }
  assert.throws(()=>queueObservation({},metrics),/metadata/);
  assert.throws(()=>queueObservation(q,null),/metadata/);
});

async function frozenBatch() {
  const epoch='synthetic-run-transfer',until=Date.now()+120000;
  const counts={IMAGE_TASKS:145,PRESENTATION_TASKS:15};
  const installed={IMAGE_TASKS:new Set(),PRESENTATION_TASKS:new Set()};
  const queue={consumers:0,empty:true,messages:0,bytes:0};
  const state={mode:'frozen',schedulerOff:true,lateWork:false,queues:{runs:queue,'runs-dlq':queue}};
  async function inventory(target) {
    const objects={};
    for (const [kind,n] of Object.entries(counts)) {
      const rows=target?[...installed[kind]].map(value=>({id:value,hasStoredData:true})):Array.from({length:n},(_,i)=>stored(i+1));
      const namespace=(target?'e':'a')+(kind==='IMAGE_TASKS'?'1':'2').repeat(31);
      objects[kind]=await collectNamespace(namespace,async(_,cursor,limit)=>{
        const i=Number(cursor??0),records=rows.slice(i,i+limit);
        return page(records,records.length?String(i+records.length):'');
      });
    }
    return {...state,objects};
  }
  const inspect=async()=>({epoch,until,d1Parity:true,reconciled:true,neverActivated:true,
    source:await inventory(false),destination:await inventory(true)});
  const copy=async(kind,sourceId,action)=>{
    const targetId=id(1000+Number.parseInt(sourceId,16));
    const exists=installed[kind].has(targetId);
    if (action==='verify') assert.ok(exists);
    else installed[kind].add(targetId);
    return {targetId,outcome:action==='verify'?'verified':exists?'unchanged':'installed',digest:sourceId};
  };
  return {epoch,inspect,copy,installed,queue};
}

test('160-task handoff resumes a lost receipt, then independently verifies every target and final inventories',async()=>{
  const f=await frozenBatch();
  let calls=0;
  await assert.rejects(transferFrozenTasks({...f,copy:async(...args)=>{
    const result=await f.copy(...args);
    if (++calls===17) throw Error('lost response');
    return result;
  }}),/lost response/);
  assert.equal(f.installed.IMAGE_TASKS.size,17);
  await assert.rejects(transferFrozenTasks(f),/incomplete/);
  const proof=await transferFrozenTasks({...f,resume:true});
  assert.deepEqual(proof.summary.IMAGE_TASKS,{installed:128,unchanged:17,verified:145});
  assert.deepEqual(proof.summary.PRESENTATION_TASKS,{installed:15,unchanged:0,verified:15});
  assert.equal((await transferFrozenTasks({...f,resume:true})).digest,proof.digest);
  assert.ok(!JSON.stringify(proof).includes(id(1001)));
});

test('tasks stop on live consumers, expired windows, mismatched targets, digest changes and late work',async()=>{
  for (const field of ['reconciled','d1Parity','neverActivated','until']) {
    const f=await frozenBatch();
    await assert.rejects(transferFrozenTasks({...f,inspect:async()=>({...await f.inspect(),[field]:false})}),/incomplete/);
    assert.equal(f.installed.IMAGE_TASKS.size,0);
  }
  for (const error of ['consumer','collision','digest','late','swap']) {
    const f=await frozenBatch();
    if (error==='consumer') f.queue.consumers=1;
    let reads=0;
    await assert.rejects(transferFrozenTasks({...f,inspect:async()=>{
      if (++reads===2 && error==='swap') {f.installed.IMAGE_TASKS.delete(id(1001));f.installed.IMAGE_TASKS.add(id(9999));}
      const state=await f.inspect();
      if (reads===3 && error==='late') state.source.lateWork=true;
      return state;
    },copy:async(...args)=>{
      const result=await f.copy(...args);
      if (error==='collision') result.targetId=id(1001);
      if (error==='digest' && args[2]==='verify') result.digest=id(9999);
      return result;
    }}),/incomplete/);
  }
});

test('legacy deployment guard stops before a mixed release, transfer, writer pin or database change',async()=>{
  const {verifyOriginalAgent}=await import('./agent-deploy-guard.mjs');
  const agentDatabase=crypto.randomUUID(),policyDatabase=crypto.randomUUID();
  const releaseId=crypto.randomUUID();
  function fixture(change,drift=false){
    const agent=[{name:'CORE_SERVICE',type:'service',service:'dinqor-core'},
      {name:'DB',type:'d1',id:agentDatabase},{name:'AGENT_RUNS',type:'queue'}];
    const gateway=[{name:'AGENT_SERVICE',type:'service',service:'dinqor-agent'},
      {name:'GATEWAY_CONFIG_DB',type:'d1',id:policyDatabase},{name:'GATEWAY_CONFIG_MODE',type:'plain_text',text:'local'}];
    const versions=[{version_id:releaseId,percentage:100}];
    change?.({agent,gateway,versions});
    let n=0;
    return {agentDatabase,policyDatabase,deployGateway:true,policyMode:'local',async read(cmd,action,...args){
      if(cmd==='deployments' && action==='status') {
        if(++n===3 && drift) versions[0].version_id=crypto.randomUUID();
        return {versions};
      }
      assert.equal(cmd,'versions');assert.equal(action,'view');
      return {resources:{bindings:args.at(-1)==='dinqor-agent'?agent:gateway}};
    }};
  }
  await verifyOriginalAgent(fixture());
  for(const change of [({agent})=>agent.push({name:'AGENT_CUTOVER_MODE',text:'drain'}),
    ({agent})=>agent.push({name:'AGENT_TRANSFER_ROLE',text:'source'}),({agent})=>agent[1].id=crypto.randomUUID(),
    ({gateway})=>gateway.push({name:'AGENT_WRITER_MODE',text:'isolated'}),({gateway})=>gateway.shift(),
    ({gateway})=>gateway[2].text='mirror',({versions})=>versions[0].percentage=90]) {
    await assert.rejects(verifyOriginalAgent(fixture(change)),/single-writer/);
  }
  await assert.rejects(verifyOriginalAgent(fixture(null,true)),/single-writer/);
  await assert.rejects(verifyOriginalAgent({...fixture(),policyMode:undefined}),/single-writer/);
});

test('bounded D1 restore preserves long UTF-8, binary, multiple oversized cells and trigger order',async t=>{
  const {prepareAgentImport,verifyAgentExport,verifyAgentRestore}=await import('./agent-d1-export.mjs');
  const db=fixture(t);
  const big="A".repeat(32767)+"🧪换行\r\n\\n' transaction; --\n".repeat(4500);
  db.prepare('UPDATE agent_event SET data_content=?').run(big);
  db.prepare('UPDATE agent_tool_invocation SET arguments_json=?,result_json=?').run(big,big+'end');
  db.prepare('INSERT INTO agent_event(conversation_id,run_version,event_type,data_content) VALUES(7,2,?,?)')
    .run('blob_test',Buffer.from('00abcdff'.repeat(28000),'hex'));
  const archive=fixtureExport(db),proof=verifyAgentExport(archive);
  const prepared=prepareAgentImport(archive,proof.archiveHash);
  assert.equal(prepared.summary.splitRows,3);
  assert.ok(prepared.summary.bufferWrites>12);
  assert.ok(prepared.summary.largestStatement<=80*1024);
  assert.equal(prepared.summary.digest,manifest(db).digest);
  assert.doesNotMatch(JSON.stringify(prepared),/transaction|INSERT|blob_test/);
  const copy=prepared.bytes();copy[0]=0;
  const {DatabaseSync}=await import('node:sqlite');
  const dest=new DatabaseSync(':memory:');t.after(()=>dest.close());
  dest.exec('BEGIN;'+prepared.bytes().toString('utf8')+'COMMIT;');
  assert.equal(dest.prepare('SELECT count(*) n FROM sqlite_schema WHERE name LIKE ?').get('%import_buffer%').n,0);
  assert.equal(dest.prepare('SELECT data_content FROM agent_event WHERE id=1').get().data_content,big);
  assert.equal(dest.prepare('SELECT count(*) n FROM admin_runtime_settings_audit').get().n,2);
  assert.deepEqual(verifyAgentRestore(archive,fixtureExport(dest),proof.archiveHash),proof);
  assert.throws(()=>prepareAgentImport(copy,proof.archiveHash),/archive changed/);
});

test('restore budget includes indexes, extra buffer writes and source parity; missing or stale usage stops import',async t=>{
  const {agentInventorySql,prepareAgentImport,verifyAgentExport}=await import('./agent-d1-export.mjs');
  const {restoreEstimate,checkRestoreBudget}=await import('./agent-import-budget.mjs');
  const db=fixture(t),archive=fixtureExport(db),proof=verifyAgentExport(archive);
  const prepared=prepareAgentImport(archive,proof.archiveHash);
  assert.equal(prepared.summary.splitRows,0);
  const before=db.prepare(agentInventorySql()).get(),after=db.prepare(agentInventorySql()).get();
  const start=Date.UTC(2026,11,15),now=start+60000;
  const usage={scope:'destination-account',start,asOf:now-1000,rowsRead:4000,rowsWritten:300};
  const input={prepared,proof,before,after,usage,importBytes:prepared.bytes()};
  const {estimate}=checkRestoreBudget(input,now);
  assert.ok(estimate.writes>estimate.rows && estimate.indexEntries>0);
  assert.equal(restoreEstimate(proof.counts,20).writes,estimate.writes+25);
  const more={...proof.counts,agent_event:proof.counts.agent_event+100};
  assert.equal(restoreEstimate(more).writes,estimate.writes+1000);
  for(const counts of [{...more,extra:1},{...more,d1_migrations:32},{...more,d1_migrations:34},{...more,agent_event:-1},{...more,agent_turn:1.2}])
    assert.throws(()=>restoreEstimate(counts),/budget/);
  const tampered=prepared.bytes();tampered[5]^=1;
  for(const change of [{importBytes:tampered},{before:null},{after:{...after,agent_event:100}}, {prepared:null},
      {usage:null},{usage:{...usage,rowsWritten:75000}},{usage:{...usage,rowsRead:4000000}},
      {usage:{...usage,rowsRead:-1}},{usage:{...usage,scope:'single-database'}},
      {usage:{...usage,start:start-86400000}},{usage:{...usage,asOf:start-1000}},{usage:{...usage,asOf:now+1}}])
    assert.throws(()=>checkRestoreBudget({...input,...change},now),/budget|inventory/);
  assert.throws(()=>checkRestoreBudget(input,now+300000),/budget/);
});
