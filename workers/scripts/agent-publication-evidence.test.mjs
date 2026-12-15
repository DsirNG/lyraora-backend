import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyReplica} from './agent-cutover.mjs';
import {testD1} from './test-d1.mjs';
import {inspectPublicationEvidence} from './agent-publication-evidence.mjs';

function setup(t) {
  const agent=emptyReplica();
  const content=testD1(new URL('../services/content-automation/migrations/',import.meta.url)).sqlite;
  t.after(()=>{agent.close();content.close();});
  agent.exec(`INSERT INTO agent_conversation(id,user_id,title,status,run_version) VALUES(7,42,'private fixture','ready',8)`);
  for(const n of [1,2,3,4,5]) {
    agent.prepare(`INSERT INTO agent_tool_invocation(conversation_id,run_version,invocation_id,tool_name,arguments_json,status,updated_at)
      VALUES(7,?,?,'publish_post',?,'UNKNOWN','2026-12-01T00:10:00Z')`).run(n,'fixture-'+n,JSON.stringify({postId:100+n,platform:'juejin'}));
    agent.prepare(`INSERT INTO agent_approval(user_id,conversation_id,run_version,invocation_id,tool_name,request_fingerprint,summary_json,status,decided_at)
      VALUES(42,7,?,?,'publish_post','fingerprint','{}','APPROVED','2026-12-01T00:00:00Z')`).run(n,'fixture-'+n);
  }
  content.exec(`INSERT INTO blog_publish_record(task_id,user_id,platform,status,external_id,delivery,updated_at,attempts) VALUES
    (-101,42,'juejin','SUCCEEDED','private-reference','draft','2026-12-01T00:03:00Z',1),
    (-102,43,'juejin','SUCCEEDED','wrong-owner','published','2026-12-01T00:03:00Z',1),
    (-103,42,'juejin','FAILED',NULL,NULL,'2026-12-01T00:11:00Z',2),
    (-104,42,'juejin','SUCCEEDED','old-reference','published','2026-11-30T23:59:59Z',1),
    (-105,42,'juejin','PENDING',NULL,NULL,'2026-12-01T00:01:00Z',1)`);
  const read=db=>(sql,params=[])=>db.prepare(sql).all(...params);
  return {agent,content,agentRead:read(agent),contentRead:read(content)};
}

test('cross-account read-only evidence never treats current article state as an invocation receipt',async t=>{
  const f=setup(t);
  for (const db of [f.agent,f.content]) db.exec('PRAGMA query_only=ON');
  const result=await inspectPublicationEvidence(f.agentRead,f.contentRead);
  assert.equal(result.requests,5);
  assert.equal(result.distinctTargets,5);
  assert.equal(result.requiresReview,true);
  assert.deepEqual(result.groups.map(g=>[g.evidence,g.timing,g.multiple]),[
    ['draft','within_window',0],['failed_record','after_unknown',1],['missing','unavailable',0],
    ['pending','within_window',0],['published','before_approval',0],
  ]);
  assert.doesNotMatch(JSON.stringify(result),/reference|fixture|postId|owner|external_id|url|2026/);
  assert.equal(f.agent.prepare("SELECT count(*) n FROM agent_tool_invocation WHERE status='UNKNOWN'").get().n,5);
});

test('approval drift, active leases, non-cloud deliveries and incomplete evidence never release the transfer',async t=>{
  const f=setup(t);
  for(const sql of ["UPDATE agent_approval SET status='REJECTED'",'UPDATE agent_approval SET user_id=43',
      "UPDATE agent_conversation SET status='running'", "UPDATE agent_tool_invocation SET execution_owner='still-active'",
      "UPDATE agent_tool_invocation SET arguments_json='bad'",`UPDATE agent_tool_invocation SET arguments_json='{"postId":101,"platform":"wechat_mp","force":true}'`,
      `UPDATE agent_approval SET summary_json='{"deliveryTrack":"local_connector"}'`,
      `UPDATE agent_tool_invocation SET arguments_json='{"postId":101,"platform":"zhihu"}'`]) {
    f.agent.exec('BEGIN;'+sql);
    await assert.rejects(inspectPublicationEvidence(f.agentRead,()=>assert.fail('must not cross service boundary')),/Unverified/);
    f.agent.exec('ROLLBACK');
  }
  await assert.rejects(inspectPublicationEvidence(f.agentRead,()=>[]),/Unverified/);
  await assert.rejects(inspectPublicationEvidence(f.agentRead,(...args)=>{
    f.agent.exec("UPDATE agent_tool_invocation SET status='FAILED' WHERE id=1");
    return f.contentRead(...args);
  }),/Unverified/);
});

test('source recheck compares the approved targets, not provider field order',async t=>{
  const f=setup(t);
  let reads=0;
  const result=await inspectPublicationEvidence(sql=>{
    const rows=f.agentRead(sql);
    if(++reads===1) return rows;
    return rows.reverse().map(r=>Object.fromEntries(Object.entries(r).reverse()));
  },f.contentRead);
  assert.equal(reads,2);
  assert.equal(result.requests,5);
  await assert.rejects(inspectPublicationEvidence(f.agentRead,(...args)=>{
    f.agent.exec(`UPDATE agent_tool_invocation SET arguments_json=json_set(arguments_json,'$.postId',91) WHERE id=1`);
    return f.contentRead(...args);
  }),/Unverified/);
});
