import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPreWriteRollback, emptyReplica, manifest, rehearse, requireDrained } from './agent-cutover.mjs';
import { rehearseTasks, taskDigest } from './agent-task-rehearsal.mjs';
import { AgentImageTaskService } from '../services/agent/.test-build/services/agent-image-task-service.js';
import { AgentPresentationTaskService } from '../services/agent/.test-build/services/agent-presentation-task-service.js';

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
  assert.equal(baseline.counts.d1_migrations,31);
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
