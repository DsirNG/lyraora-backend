import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyServiceRequestToken} from '@dinqor/worker-runtime';
import {testD1} from '../../../scripts/test-d1.mjs';
import worker from '../.test-build/index.js';

function fixture(t) {
  const db=testD1(new URL('../migrations/',import.meta.url));
  t.after(()=>db.close());
  const env={DB:db.binding,AGENT_RUNS:{async send(){assert.fail('unexpected dispatch');}},
    RUNTIME_SETTINGS_ENABLED:'true',RUNTIME_SETTINGS_ENCRYPTION_KEY:'invalid-fixture'};
  return {env,sql:db.sqlite};
}

test('idle sweep touches only the three indexed outbox paths; consumers still require managed settings',async t=>{
  const {env,sql}=fixture(t);
  const prepare=t.mock.method(env.DB,'prepare');
  const before=sql.prepare('SELECT total_changes() n').get().n;
  await worker.scheduled({},env);
  assert.equal(sql.prepare('SELECT total_changes() n').get().n,before);
  assert.equal(prepare.mock.callCount(),3);
  for(const {arguments:[query]} of prepare.mock.calls) {
    assert.doesNotMatch(query,/runtime_settings/);
    const plan=sql.prepare('EXPLAIN QUERY PLAN '+query).all(...Array(query.split('?').length-1).fill('now'));
    assert.match(plan.map(r=>r.detail).join(' '),query.includes('agent_model_charge')?/idx_agent_pending_charge/:/idx_agent_turn_pending/);
  }
  sql.exec(`INSERT INTO admin_runtime_settings VALUES(1,1,'invalid','2021-01-01',7,'[]')`);
  let retries=0,acks=0;
  await worker.queue({queue:'fixture',messages:[{body:{userId:7,conversationId:1,runVersion:1,deepThinking:false},
    ack(){acks++;},retry(){retries++;}}]},env,{});
  assert.equal(acks,0);
  assert.equal(retries,1);
  assert.equal(prepare.mock.callCount(),5);
  for(const call of prepare.mock.calls.slice(3)) assert.match(call.arguments[0],/runtime_settings/);
});

test('failed dispatch stays pending; approval recovery never runs the turn or resends leased work',async t=>{
  const {env,sql}=fixture(t);
  sql.exec(`INSERT INTO agent_conversation(id,user_id,title,status,run_version) VALUES(1,7,'fixture','running',1);
    INSERT INTO agent_turn(conversation_id,run_version,claim_id,dispatch_json,created_at)
    VALUES(1,1,'claim','{"deepThinking":false,"language":{}}','2021-01-01T00:00:00Z');`);
  const messages=[];
  env.AGENT_RUNS.send=async value=>{messages.push(value);if(messages.length===1)throw Error('queue offline');};
  await worker.scheduled({},env);
  assert.equal(messages.length,1);
  assert.equal(sql.prepare('SELECT dispatched_at FROM agent_turn').get().dispatched_at,null);
  await worker.scheduled({},env);
  assert.equal(messages.length,2);
  assert.deepEqual(messages[0],messages[1]);
  assert.ok(sql.prepare('SELECT dispatched_at FROM agent_turn').get().dispatched_at);
  sql.exec(`INSERT INTO agent_tool_invocation(conversation_id,run_version,invocation_id,tool_name,arguments_json,status)
      VALUES(1,1,'fixture','publish_post','{}','RUNNING');
    INSERT INTO agent_approval(id,user_id,conversation_id,run_version,invocation_id,tool_name,request_fingerprint,summary_json,status,decided_at)
      VALUES(5,7,1,1,'fixture','publish_post','fingerprint','{}','APPROVED','2021-01-01T00:01:00Z');`);
  await worker.scheduled({},env);
  assert.deepEqual(messages[2],{kind:'approval',userId:7,conversationId:1,approvalId:5});
  sql.exec("UPDATE agent_tool_invocation SET execution_lease_at='2021-01-01T00:02:00Z'");
  await worker.scheduled({},env);
  assert.equal(messages.length,3);
});

test('only due charges are authenticated to Core; failed delivery keeps its key and visibility delay',async t=>{
  const {env,sql}=fixture(t);
  sql.exec(`INSERT INTO agent_model_charge(model_call_id,charge_json,retry_after,delivered_at) VALUES
    ('due','{"bizKey":"due"}','2021-01-01',NULL),('later','{"bizKey":"later"}','2099-01-01',NULL),
    ('done','{"bizKey":"done"}','2021-01-01','2021-01-02');`);
  const calls=[];
  env.CLUSTER_INTERNAL_SECRET='offline-only-fake-cluster-secret-test';
  env.CORE_SERVICE={async fetch(request){
    const authenticated=await verifyServiceRequestToken(request.headers.get('x-dinqor-service-token'),'core',env);
    calls.push([request.url,authenticated,(await request.json()).bizKey]);
    return calls.length===1 ? new Response('',{status:503}) : Response.json({code:200});
  }};
  await worker.scheduled({},env);
  await worker.scheduled({},env);
  assert.deepEqual(calls,[['https://core.internal/internal/agent/billing/charge-tokens',true,'due']]);
  assert.equal(sql.prepare("SELECT delivered_at FROM agent_model_charge WHERE model_call_id='due'").get().delivered_at,null);
  sql.exec("UPDATE agent_model_charge SET retry_after='2021-01-01' WHERE model_call_id='due'");
  await worker.scheduled({},env);
  await worker.scheduled({},env);
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0],calls[1]);
  assert.ok(sql.prepare("SELECT delivered_at FROM agent_model_charge WHERE model_call_id='due'").get().delivered_at);
});

test('cross-account settlement uses only the authenticated HTTPS contract and never a model route',async t=>{
  const {env,sql}=fixture(t);
  sql.exec(`INSERT INTO agent_model_charge(model_call_id,charge_json,retry_after) VALUES('due','{"bizKey":"due"}','2021-01-01')`);
  env.CORE_SERVICE_URL='https://core.example';
  env.CORE_SERVICE_TOKEN='fixture-only';
  const calls=[];
  t.mock.method(globalThis,'fetch',async request=>{
    calls.push([request.url,request.redirect,request.headers.get('x-dinqor-service-token'),await request.json()]);
    return Response.json({code:200});
  });
  await worker.scheduled({},env);
  await worker.scheduled({},env);
  assert.deepEqual(calls,[['https://core.example/internal/agent/billing/charge-tokens','manual','fixture-only',{bizKey:'due'}]]);
  assert.ok(sql.prepare('SELECT delivered_at FROM agent_model_charge').get().delivered_at);
});
