import test from 'node:test';
import assert from 'node:assert/strict';
import {testD1} from '../../../scripts/test-d1.mjs';
import {signJwtToken} from '@dinqor/worker-runtime';
import worker, {AgentImageTaskObject,AgentPresentationTaskObject} from '../.test-build/index.js';

const secret='offline-cutover-identity-only-not-production';
const base={JWT_SECRET:secret,INTERNAL_SERVICE_TOKEN:'fixture-service'};
const ctx={waitUntil(){throw Error('Unexpected background work');}};
function fixture(t) {
  const db=testD1(new URL('../migrations/',import.meta.url));
  t.after(()=>db.close());
  db.sqlite.exec(`INSERT INTO agent_conversation(id,user_id,title,run_version,status,updated_at)
    VALUES(9,7,'old',1,'running','2021-01-01T00:00:00.000Z');
    INSERT INTO agent_turn(conversation_id,run_version,claim_id,dispatch_json,created_at)
    VALUES(9,1,'claim','{"deepThinking":false,"language":{}}','2021-01-01T00:00:00.000Z');`);
  return db;
}
async function get(path,env,user=7) {
  const token=await signJwtToken(String(user),secret,{role:'USER',type:'access'},60);
  return worker.fetch(new Request('https://agent.test'+path,{headers:{authorization:'Bearer '+token,
    'x-dinqor-authenticated-user-id':String(user),'x-dinqor-service-token':base.INTERNAL_SERVICE_TOKEN}}),env,ctx);
}

test('cutover: history remains owner-scoped and never repairs stale runs in drain or frozen mode',async t=>{
  const db=fixture(t);
  db.sqlite.exec('PRAGMA query_only=ON');
  for (const mode of ['drain','frozen']) {
    const env={...base,DB:db.binding,AGENT_CUTOVER_MODE:mode};
    for (const path of ['/api/agent/projects','/api/agent/conversations','/api/agent/conversations/9/messages'])
      assert.equal((await get(path,env)).status,200,path);
    const response=await get('/api/agent/conversations/9',env);
    assert.equal(response.status,200);
    assert.equal((await response.json()).data.conversation.status,'running');
    assert.equal((await get('/api/agent/conversations/9',env,8)).status,404);
    assert.equal((await worker.fetch(new Request('https://agent.test/api/agent/conversations'),env,ctx)).status,401);
  }
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM agent_event').get().n,0);
  db.sqlite.exec('PRAGMA query_only=OFF');
  const restored=await get('/api/agent/conversations/9',{...base,DB:db.binding});
  assert.equal(restored.status,200);
  // The shared testD1 batch double reports changes=0; verify the committed state directly.
  assert.equal(db.sqlite.prepare('SELECT status FROM agent_conversation WHERE id=9').get().status,'failed');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM agent_event').get().n,1);
  assert.equal((await (await get('/api/agent/conversations/9',{...base,DB:db.binding})).json()).data.conversation.status,'failed');
});

test('cutover rejects all other transports, callbacks and diagnostics before D1; never signals write readiness',async()=>{
  for (const mode of ['drain','frozen','typo','']) {
    const env={...base,AGENT_CUTOVER_MODE:mode,get DB(){throw Error('Unexpected database access');}};
    for (const [method,path] of [['POST','/api/agent/conversations'],['PUT','/api/agent/conversations/9/project'],
      ['DELETE','/api/agent/conversations/9/pin'],['GET','/ws/agent'],['GET','/api/agent/plugins/oauth/callback'],
      ['GET','/internal/admin/external-diagnostics'],['GET','/readyz'],['GET','/api/agent/conversations/9/events']]) {
      const response=await worker.fetch(new Request('https://agent.test'+path,{method,headers:{
        'x-dinqor-service-token':base.INTERNAL_SERVICE_TOKEN,'x-cutover-mode':'live'}}),env,ctx);
      assert.equal(response.status,503);
      assert.equal((await response.json()).code,503);
      assert.equal(response.headers.get('cache-control'),'no-store');
      assert.equal(response.headers.get('retry-after'),'60');
    }
    assert.equal((await worker.fetch(new Request('https://agent.test/healthz'),env,ctx)).status,200);
    assert.equal((await worker.fetch(new Request('https://agent.test/api/agent/conversations',{method:'POST'}),env,ctx)).status,401);
    if (mode==='' || mode==='typo') assert.equal((await get('/api/agent/conversations',env)).status,503);
  }
});

test('drain can dispatch existing work; freeze stops redispatch, settlements and acks even on late delivery',async t=>{
  const db=fixture(t);
  const sent=[];
  await worker.scheduled({}, {...base,DB:db.binding,AGENT_CUTOVER_MODE:'drain',AGENT_RUNS:{async send(work){sent.push(work);}}});
  assert.equal(sent.length,1);
  assert.equal(sent[0].conversationId,9);
  for (const mode of ['frozen','typo']) {
    const env={AGENT_CUTOVER_MODE:mode,get DB(){throw Error('Unexpected database access');}};
    await worker.scheduled({},env);
    const retries=[];
    const messages=[sent[0],{kind:'approval'}].map(body=>({body,ack(){assert.fail('Must not acknowledge');},retry(options){retries.push(options);}}));
    await worker.queue({queue:'fixture',messages},env,ctx);
    assert.deepEqual(retries,[{delaySeconds:300},{delaySeconds:300}]);
  }
});

test('late presentation and image alarms retain wakeups without invoking providers or rewriting task state',async()=>{
  for (const ObjectType of [AgentPresentationTaskObject,AgentImageTaskObject]) {
    const alarms=[];
    const obj=new ObjectType({storage:{async setAlarm(time){alarms.push(time);}}},
      {AGENT_CUTOVER_MODE:'frozen',get DB(){throw Error('Unexpected database access');}});
    for (const path of ['start','revise','retry','cancel']) {
      assert.equal((await obj.fetch(new Request('https://task.test/'+path,{method:'POST'}))).status,503);
    }
    const before=Date.now();
    await obj.alarm();
    assert.equal(alarms.length,1);
    assert.ok(alarms[0]>=before+300000);
  }
});
