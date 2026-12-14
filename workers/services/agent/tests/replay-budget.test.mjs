import test from 'node:test';
import assert from 'node:assert/strict';
import {testD1} from '../../../scripts/test-d1.mjs';
import {D1AgentRunMapper} from '../.test-build/mappers/d1-agent-run-mapper.js';
import {replayDelay, replayPage} from '../.test-build/services/agent-replay.js';
import {CoreModelGatewayMapper} from '../.test-build/mappers/core-model-gateway-mapper.js';
import {handleAgentRunRequest} from '../.test-build/controllers/agent-run-controller.js';

function setup(t) {
  const db = testD1(new URL('../migrations/',import.meta.url));
  t.after(()=>db.close());
  db.sqlite.exec(`INSERT INTO agent_conversation(id,user_id,title,status,run_version) VALUES(1,42,'private','running',3);
    INSERT INTO agent_event(conversation_id,run_version,event_type,data_content) VALUES(1,2,'started','{}');`);
  return db;
}

test('one owner-checked index seek for active, empty and final replay pages, no temp sort',async t=>{
  const db=setup(t);
  const prepare=t.mock.method(db.binding,'prepare');
  const repo=new D1AgentRunMapper(db.binding);
  assert.deepEqual(await replayPage(repo,42,1,3,0),{running:true,events:[]});
  assert.equal(prepare.mock.callCount(),1);
  const plan=db.sqlite.prepare('EXPLAIN QUERY PLAN '+prepare.mock.calls[0].arguments[0]).all(3,0,1,42).map(r=>r.detail).join(' ');
  assert.match(plan,/idx_agent_event_conversation_run_id/);
  assert.doesNotMatch(plan,/TEMP B-TREE|SCAN e/);
  db.sqlite.exec(`INSERT INTO agent_event(conversation_id,run_version,event_type,data_content) VALUES(1,3,'answer_delta','"hello"'),(1,3,'complete','{}'); UPDATE agent_conversation SET status='ready';`);
  assert.deepEqual(await replayPage(repo,99,1,3,0),{running:false,events:[]});
  const end=await replayPage(repo,42,1,3,2);
  assert.equal(end.running,false);
  assert.deepEqual(end.events.map(x=>x.id),[3]);
  assert.equal(end.events[0].eventType,'complete');
});

test('adaptive replay backs off, resets on activity and bounds idle load',()=>{
  let calls=0;
  for(let elapsed=0;elapsed<60000;) elapsed+=replayDelay(++calls);
  assert.ok(calls<=36);
  assert.equal(replayDelay(0),500);
  assert.equal(replayDelay(100),2000);
});

test('SSE reconnect paginates a completed run and uses Last-Event-ID instead of repeating text',async t=>{
  const db=setup(t);
  const add=db.sqlite.prepare(`INSERT INTO agent_event(conversation_id,run_version,event_type,data_content) VALUES(1,3,?,'{}')`);
  for(let i=0;i<202;i++) add.run('answer_delta');
  add.run('complete');db.sqlite.exec("UPDATE agent_conversation SET status='ready'");
  const repo=new D1AgentRunMapper(db.binding);
  const service={getConversation:repo.findOwnedConversation.bind(repo),ownedEventPage:repo.ownedEventPage.bind(repo)};
  const response=await handleAgentRunRequest(new Request('https://test/api/agent/conversations/1/events?runVersion=3&afterEventId=1',{headers:{'Last-Event-ID':'3'}}),service,async()=>42);
  assert.equal(response.status,200);
  const body=await response.text();
  assert.deepEqual([...body.matchAll(/^id: (\d+)$/gm)].map(m=>Number(m[1])),Array.from({length:201},(_,i)=>i+4));
  assert.equal((body.match(/event: complete/g)||[]).length,1);
});

test('candidate memoization coalesces requests per graph, evicts failures and does not share mutable arrays',async t=>{
  let calls=0;
  const service={fetch:async()=>{if(++calls===1)return new Response('',{status:503});return Response.json({managed:true,candidates:[]})}};
  const env={CORE_SERVICE:service,CORE_SERVICE_URL:'https://core.example',CORE_SERVICE_TOKEN:'test'};
  const mapper=new CoreModelGatewayMapper(env);
  await assert.rejects(mapper.candidates());
  const [a,b]=await Promise.all([mapper.candidates(),mapper.candidates()]);
  assert.equal(calls,2); a.endpoints.push({});assert.deepEqual(b.endpoints,[]);
  await new CoreModelGatewayMapper(env).candidates();assert.equal(calls,3);
  const now=Date.now();t.mock.method(Date,'now',()=>now+31000);await mapper.candidates();assert.equal(calls,4);
});

test('recovery starts with the sparse pending outbox and seeks only invocations for that turn',async t=>{
  const db=setup(t), repo=new D1AgentRunMapper(db.binding);
  const prepare=t.mock.method(db.binding,'prepare');
  await repo.pendingApprovalDispatches();
  await repo.pendingDispatches();
  assert.equal(prepare.mock.callCount(),2);
  for(const {arguments:[sql]} of prepare.mock.calls) {
    const plan=db.sqlite.prepare('EXPLAIN QUERY PLAN '+sql).all(...Array(sql.split('?').length-1).fill('now')).map(r=>r.detail);
    assert.match(plan[0],/idx_agent_turn_pending/);
    assert.match(plan.join(' '),/idx_agent_tool_invocation_conversation_run .*conversation_id=\? AND run_version=\?/);
    assert.doesNotMatch(plan.join(' '),/idx_agent_approval_pending|idx_agent_tool_invocation_status_updated|SCAN [ia] /);
  }
});
