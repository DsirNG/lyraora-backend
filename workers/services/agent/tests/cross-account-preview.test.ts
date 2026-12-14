import test from 'node:test';
import assert from 'node:assert/strict';
import {testD1} from '../../../scripts/test-d1.mjs';
import identity from '../../../scripts/agent-probe/identity.mjs';
import agent from '../../../scripts/agent-probe/agent.mjs';
import gateway from '../../../scripts/agent-probe/gateway.mjs';

const base = () => ({PROBE_UNTIL:String(Date.now()+60_000),JWT_SECRET:'dedicated-fixture-only-not-a-real-key'});
const operator = () => new Request('https://client.test/verify',{method:'POST',headers:{authorization:'Bearer fixture-operator'}});

test('isolated preview uses only fixture claims and never returns D1 rows',async t=>{
  const db=testD1(new URL('../migrations/',import.meta.url));
  t.after(()=>db.close());
  const client={...base(),AGENT_SERVICE_URL:'https://agent.test',AGENT_SERVICE_TOKEN:'fixture-agent',PROBE_OPERATOR:'fixture-operator'};
  const target={...base(),AGENT_CUTOVER_MODE:'frozen',DB:db.binding,INTERNAL_SERVICE_TOKEN:'fixture-agent',CORE_SERVICE_URL:'https://identity.test',CORE_SERVICE_TOKEN:'fixture-core'};
  const auth={...base(),INTERNAL_SERVICE_TOKEN:'fixture-core'};
  const calls=[];
  t.mock.method(globalThis,'fetch',async (input,init)=>{
    const req=new Request(input,init);
    const u=new URL(req.url);
    calls.push(u.pathname);
    assert.equal(req.redirect,'manual');
    if(u.origin==='https://agent.test') return agent.fetch(req,target,{});
    if(u.origin==='https://identity.test') return identity.fetch(req,auth);
    throw Error('Unexpected transport');
  });
  const response=await gateway.fetch(operator(),client);
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{anonymousAgent:401,active:200,empty:true,models:true,revoked:401});
  assert.deepEqual(calls,['/api/agent/conversations','/api/agent/conversations','/internal/agent/auth/resolve','/internal/agent/model-config',
    '/api/agent/conversations','/internal/agent/auth/resolve']);
  db.sqlite.exec("INSERT INTO agent_conversation(user_id,title) VALUES(41,'not-returned')");
  const drift=await gateway.fetch(operator(),client);
  assert.equal(drift.status,502);
  assert.deepEqual(await drift.json(),{anonymousAgent:401,active:409,revoked:401});
});

test('preview closes on expiry or unexpected production bindings and cannot forward mutations',async()=>{
  const client={...base(),PROBE_OPERATOR:'fixture-operator'};
  for (const change of [{PROBE_UNTIL:'1'},{PROBE_UNTIL:String(Date.now()+3600_000)}, {CLUSTER_INTERNAL_SECRET:'fixture'},
    {MASTER_ENCRYPTION_KEY:'fixture'}, {DB:{}},{AGENT_RUNS:{}},{AGENT_SERVICE:{}},{CORE_SERVICE:{}}]) {
    assert.equal((await gateway.fetch(operator(),{...client,...change})).status,404);
  }
  assert.equal((await gateway.fetch(new Request('https://client.test/verify',{method:'POST'}),client)).status,401);
  for (const [path,method] of [['/api/agent/conversations','POST'],['/api/agent/conversations?size=100','GET'],['/internal/admin/diagnostics','GET']]) {
    assert.equal((await agent.fetch(new Request('https://agent.test'+path,{method}),{...base(),DB:{}},{})).status,404);
  }
});

test('disposable Pages caller pins both destinations and forwards only the short-lived operator proof',async t=>{
  const {pagesCheck}=await import('../../../scripts/agent-probe/pages-check.mjs');
  const {createHash}=await import('node:crypto');
  const cfg={identity:'https://fixture-identity-dinqor-gateway.test.workers.dev',client:'https://fixture-client-dinqor-gateway.test.workers.dev',
    expires:base().PROBE_UNTIL,hash:createHash('sha256').update('Bearer fixture-operator').digest('hex')};
  assert.throws(()=>pagesCheck({...cfg,client:'https://external.invalid'}));
  assert.throws(()=>pagesCheck({...cfg,identity:cfg.identity+'/other'}));
  const script=pagesCheck(cfg);
  assert.equal(script.includes('fixture-operator'),false);
  const pages=(await import('data:text/javascript;base64,'+Buffer.from(script).toString('base64'))).default;
  const calls=[];
  t.mock.method(globalThis,'fetch',async (input,init)=>{
    const req=new Request(input,init);
    assert.equal(req.redirect,'manual');
    assert.equal(req.method,'POST');
    calls.push([req.url,req.headers.has('authorization')]);
    return req.headers.has('authorization') ? Response.json({active:200,anonymousAgent:401,empty:true,models:true,revoked:401,debug:'private'}) : new Response(null,{status:401});
  });
  assert.equal((await pages.fetch(new Request('https://client.test/verify',{method:'POST'}))).status,401);
  assert.equal(calls.length,0);
  const response=await pages.fetch(operator());
  assert.deepEqual(await response.json(),{anonymousIdentity:401,anonymousClient:401,anonymousAgent:401,active:200,empty:true,models:true,revoked:401});
  assert.deepEqual(calls,[[cfg.identity+'/internal/agent/auth/resolve',false],[cfg.client+'/verify',false],[cfg.client+'/verify',true]]);
});
