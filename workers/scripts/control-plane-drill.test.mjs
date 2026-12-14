import assert from 'node:assert/strict';
import test from 'node:test';
import { testD1 } from './test-d1.mjs';
import { workerWithAdminSettings } from './admin-settings-fixture.mjs';
import { clusterService } from '../packages/runtime/src/settings.ts';
import gateway from '../services/gateway/.test-build/index.js';
import admin from '../services/gateway/.test-build/admin.js';
import edge from '../services/gateway/.test-build/admin-edge.js';
import center from '../services/config-center/.test-build/index.js';
import core from '../services/core/.test-build/index.js';
import { hashPassword } from '../services/core/.test-build/password.js';
import agent from '../services/agent/.test-build/index.js';
import content from '../services/content-automation/.test-build/index.js';

// Only Redis and the network transport are doubles. Each Worker has its own migrated SQLite store.
test('control outage: cold login, conversation, hot topics, admin isolation, recovery and forward rollback', async t => {
  const database = name => {
    const db = testD1(new URL(`../services/${name}/migrations/`,import.meta.url));
    t.after(()=>db.close());
    return db;
  };
  const policy = database('gateway'), settings = database('config-center'), users = database('core');
  const conversations = database('agent'), topics = database('content-automation');
  const centerEnv = { DB:settings.binding, INTERNAL_SERVICE_TOKEN:'fixture-center', RUNTIME_SETTINGS_ENCRYPTION_KEY:Buffer.alloc(32,11).toString('base64') };
  const config = clusterService(centerEnv,'gateway');
  const origin = 'https://workspace.example', adminOrigin = 'https://admin.example';
  const publish = (revision,allowed) => config.save({revision,values:{CORS_ALLOWED_ORIGINS:allowed,GATEWAY_RATE_LIMIT_ENABLED:'true'},reset:[]},1);
  await publish(0,origin);
  const base = {JWT_SECRET:'integration-fixture-key-only-not-for-production', AUTH_PASSWORD_PEPPER:'integration-fixture-pepper-only-not-for-production'};
  const password = 'offline-fixture-password';
  const hashed = await hashPassword(password,base.AUTH_PASSWORD_PEPPER);
  for (const [id,name,role] of [[1,'operator','ADMIN'],[2,'reader','USER']]) {
    users.sqlite.prepare('INSERT INTO sys_user(id,username,role,password,phone_hash,phone_masked) VALUES (?,?,?,?,?,?)').run(id,name,role,hashed,`fixture-${id}`,'138****0000');
  }
  conversations.sqlite.exec("INSERT INTO agent_conversation(id,user_id,title,status,run_version) VALUES(313,2,'offline fixture','ready',1)");
  const now = new Date().toISOString();
  topics.sqlite.prepare("INSERT INTO hot_topic_snapshot(id,platform,board_name,fetched_at,item_count,created_at) VALUES(1,'weibo','fixture',?,1,?)").run(now,now);
  topics.sqlite.exec("INSERT INTO hot_topic_item(snapshot_id,platform,rank,title,normalized_title,url) VALUES(1,'weibo',1,'离线选题','离线选题','https://example.org/item')");
  const binding = (worker,owner,env) => {
    const service = workerWithAdminSettings(worker,owner);
    return {fetch:req=>service.fetch(req,env,{waitUntil(){}})};
  };
  const coreBinding = binding(core,'core',{...base,DB:users.binding, INTERNAL_SERVICE_TOKEN:'fixture-core',
    UPSTASH_REDIS_REST_URL:'https://redis.test',UPSTASH_REDIS_REST_TOKEN:'fixture-redis',
    CONFIG_CENTER_URL:'https://center.test',CONFIG_CENTER_TOKEN:centerEnv.INTERNAL_SERVICE_TOKEN,CONFIG_CENTER_MODE:'remote'});
  const contentBinding = binding(content,'content-automation',{DB:topics.binding,INTERNAL_SERVICE_TOKEN:'fixture-content',HOT_TOPICS_ENABLED:'true'});
  let offline=false, centerCalls=0;
  t.mock.method(globalThis,'fetch',async (input,init)=>{
    const req = new Request(input,init), url = new URL(req.url);
    if (url.origin==='https://center.test') {
      centerCalls++;
      if (offline) throw Error('configuration service offline');
      return center.fetch(req,centerEnv);
    }
    if (url.origin==='https://content.test') return contentBinding.fetch(req);
    if (url.origin==='https://redis.test') {
      const commands=await req.json();
      const result=cmd=>({result:cmd[0]==='GET'?null:1});
      return Response.json(url.pathname==='/pipeline'?commands.map(result):result(commands));
    }
    throw Error('Unexpected outgoing request');
  });
  const env={...base,CORE_SERVICE:coreBinding,CORE_SERVICE_TOKEN:'fixture-core', ADMIN_SITE_ORIGIN:adminOrigin,
    GATEWAY_CONFIG_MODE:'local',GATEWAY_CONFIG_DB:policy.binding,GATEWAY_RATE_LIMITER:{async limit(){return {success:true};}},
    AGENT_SERVICE:binding(agent,'agent',{JWT_SECRET:base.JWT_SECRET,DB:conversations.binding,INTERNAL_SERVICE_TOKEN:'fixture-agent',CORE_SERVICE:coreBinding,CORE_SERVICE_TOKEN:'fixture-core'}),
    AGENT_SERVICE_TOKEN:'fixture-agent',CONTENT_AUTOMATION_SERVICE_URL:'https://content.test',CONTENT_AUTOMATION_SERVICE_TOKEN:'fixture-content'};
  const call=async(path,{manage=false,token,method='GET',body,expected=200,site=manage?adminOrigin:origin}={})=>{
    const req=new Request('https://gateway.test'+path,{method,headers:{origin:site,'content-type':'application/json','cf-connecting-ip':'192.0.2.12',...(token?{authorization:'Bearer '+token}:{})},body:body?JSON.stringify(body):undefined});
    const res=manage?await edge.fetch(req,{ADMIN_INGRESS:{fetch:r=>admin.fetch(r,env)}}):await gateway.fetch(req,env);
    const data=await res.json();
    assert.equal(res.status,expected,`${method} ${path}: ${res.status} ${data.message??''}`);
    if (expected===200) assert.equal(res.headers.get('access-control-allow-origin'),site);
    return data.data;
  };
  const login=async(account,manage)=>(await call('/api/auth/login',{manage,method:'POST',body:{type:'password',account,password}})).accessToken;
  await gateway.scheduled({},env);
  const operator=await login('operator',true);
  const view='/api/admin/runtime-settings/gateway';
  assert.equal((await call(view,{manage:true,token:operator})).revision,1);
  offline=true;
  await assert.rejects(gateway.scheduled({},env));
  env.GATEWAY_CONFIG_DB={...policy.binding};
  const before=centerCalls;
  const token=await login('reader',false);
  assert.equal((await call('/api/agent/conversations/313',{token})).conversation.title,'offline fixture');
  const board=await call('/api/hot-topics/boards?platform=weibo',{token});
  const topic=board.boards[0].items[0];
  assert.equal(topic.title,'离线选题');
  const saved=await call('/api/hot-topics/saved',{token,method:'POST',body:{topic}});
  assert.equal((await call('/api/hot-topics/saved',{token})).topics.length,1);
  await call(`/api/hot-topics/saved/${saved.topic.savedId}`,{token,method:'DELETE'});
  assert.equal((await call('/api/hot-topics/saved',{token})).topics.length,0);
  await call(view,{manage:true,token,expected:403});
  assert.equal(centerCalls,before);
  await call(view,{manage:true,token:operator,expected:503});
  offline=false;
  assert.equal((await call(view,{manage:true,token:operator})).revision,1);
  const promote = async (revision, allowed) => call(view,{manage:true,token:operator,method:'PUT',
    body:{revision,values:{CORS_ALLOWED_ORIGINS:allowed},reset:[]}});
  const shared=await call('/api/admin/runtime-settings/shared',{manage:true,token:operator,method:'PUT',
    body:{revision:0,values:{STORAGE_SERVICE_URL:'https://storage.example'},reset:[]}});
  assert.equal(shared.syncResults.core,'ok');
  assert.equal(shared.syncResults.agent,'ok');
  assert.equal(shared.syncResults['content-automation'],'ok');
  assert.equal('_fanoutValues' in shared,false);
  assert.equal((await promote(1,'https://other.example')).revision,2);
  await call('/healthz',{expected:403});
  assert.equal((await promote(2,origin)).revision,3);
  await call('/healthz');
  assert.equal(policy.sqlite.prepare('SELECT revision FROM gateway_policy').get().revision,3);
});
