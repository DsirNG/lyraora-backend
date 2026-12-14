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
