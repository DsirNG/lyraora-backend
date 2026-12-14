import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {stagingConfig} from '../../../scripts/agent-staging.mjs';

const config = ts.parseConfigFileTextToJson('wrangler.jsonc',readFileSync(new URL('../wrangler.jsonc',import.meta.url),'utf8')).config;
const db = {name:'dinqor-agent-staging',uuid:'00000000-0000-4000-8000-000000000001'};
const agent = 'a'.repeat(32), core = 'b'.repeat(32);

test('dark deployment refuses a shared account, missing identities and production databases',()=>{
  for (const args of [[agent,agent,db],[null,core,db],[agent,core,{...db,name:'dinqor-agent'}],[agent,core,{}]]) {
    assert.throws(()=>stagingConfig(...args,config));
  }
});

test('dark deployment does not inherit production secrets, routes, triggers or service bindings',()=>{
  const output = stagingConfig(agent,core,db,{...config,vars:{SECRET:'private'},routes:['example.com/*'],workers_dev:true});
  assert.equal(output.workers_dev,false);
  assert.equal(output.preview_urls,false);
  assert.deepEqual(output.routes,[]);
  assert.deepEqual(output.triggers.crons,[]);
  assert.equal(output.queues.consumers,undefined);
  assert.deepEqual(output.queues.producers,[{binding:'AGENT_RUNS',queue:'dinqor-agent-staging-runs'}]);
  assert.equal(output.services,undefined);
  assert.equal(output.secrets,undefined);
  assert.equal(output.d1_databases[0].database_id,db.uuid);
  assert.equal(output.durable_objects.bindings.length,2);
  assert.equal(output.vars.AGENT_CHAT_ENABLED,'false');
  assert.equal(output.vars.AGENT_CUTOVER_MODE,'frozen');
  assert.doesNotMatch(JSON.stringify(output),/private|example\.com|dinqor-agent-local/);
});

import {sealedDestination,verifySealedBindings} from '../../../scripts/agent-destination.mjs';
function destinationFixture() {
  const databases=[db,{name:'dinqor-agent',uuid:crypto.randomUUID()}];
  return {agent,business:core,selected:agent,subdomain:'dedicated',databases,staging:db,
    workers:[{id:db.name}],source:structuredClone(config),
    queues:['dinqor-agent-runs','dinqor-agent-runs-dlq'].map(queue_name=>({queue_name,
      producers_total_count:0,consumers_total_count:0,metrics:{backlog_count:0,backlog_bytes:0,oldest_message_timestamp_ms:0}}))};
}

test('sealed first install has its own blank database, no production admission or staging references',()=>{
  const f=destinationFixture();
  f.source.vars.SECRET='not-copied';
  const cfg=sealedDestination(f);
  assert.equal(cfg.account_id,agent);
  assert.equal(cfg.name,'dinqor-agent');
  assert.equal(cfg.d1_databases[0].database_id,f.databases[1].uuid);
  assert.equal(cfg.vars.AGENT_CUTOVER_MODE,'frozen');
  assert.equal(cfg.vars.CORE_SERVICE_URL,'https://dinqor-core.dinqor.workers.dev');
  assert.equal(cfg.workers_dev,false);assert.equal(cfg.preview_urls,false);
  assert.deepEqual(cfg.routes,[]);assert.deepEqual(cfg.triggers.crons,[]);
  assert.deepEqual(cfg.queues,{producers:[{binding:'AGENT_RUNS',queue:'dinqor-agent-runs'}]});
  assert.doesNotMatch(JSON.stringify(cfg),/not-copied|services|secrets|staging|keep_vars|transfer|local/i);
});

test('sealed first install rejects existing services, shared data, incomplete queue metadata and migration drift',()=>{
  for(const mutate of [f=>f.agent=core,f=>f.selected=core,f=>f.subdomain='dinqor',f=>f.subdomain=undefined,
    f=>f.databases[1].uuid=db.uuid,f=>f.workers.push({id:'dinqor-agent'}),f=>f.workers=[],f=>f.queues.pop(),
    f=>f.queues[1].consumers_total_count=1,f=>f.queues[0].producers_total_count=1,f=>f.queues[0].metrics={},
    f=>f.queues[1].metrics.backlog_count=1,f=>f.source.migrations[0].deleted_classes=['AgentImageTaskObject'],
    f=>f.source.durable_objects.bindings[0].script_name='dinqor-agent-staging',f=>f.source.main='src/task-transfer-private.ts']) {
    const f=destinationFixture();mutate(f);assert.throws(()=>sealedDestination(f));
  }
});

test('post-install receipts require exact sealed bindings with separate object namespaces and no secrets',()=>{
  const cfg=sealedDestination(destinationFixture()),id=cfg.d1_databases[0].database_id;
  const bindings=[{name:'DB',type:'d1',id},{name:'AGENT_RUNS',type:'queue',queue_name:'dinqor-agent-runs'},
    ...cfg.durable_objects.bindings.map((b,i)=>({...b,type:'durable_object_namespace',namespace_id:String(i).repeat(32)})),
    ...Object.entries(cfg.vars).map(([name,text])=>({name,text,type:'plain_text'}))];
  verifySealedBindings(bindings,id);
  for(const change of [b=>b[0].id=db.uuid,b=>b[1].queue_name='dinqor-agent-staging-runs',b=>b[2].namespace_id=b[3].namespace_id,
    b=>b.push({type:'secret_text',name:'SECRET'}),b=>b[4].text='live',b=>b.pop()]) {
    const bad=structuredClone(bindings);change(bad);assert.throws(()=>verifySealedBindings(bad,id));
  }
});
