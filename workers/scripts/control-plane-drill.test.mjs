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
import { CoreAuthMapper } from '../services/agent/.test-build/mappers/core-auth-mapper.js';
import { CoreAgentBillingMapper } from '../services/agent/.test-build/mappers/core-agent-billing-mapper.js';
import { CoreModelGatewayMapper } from '../services/agent/.test-build/mappers/core-model-gateway-mapper.js';
import content from '../services/content-automation/.test-build/index.js';

// Only Redis and the network transport are doubles. Each Worker has its own migrated SQLite store.
for (const mode of ['bound','HTTPS split','source','isolated']) test(mode + ' control outage: cold login, conversation, hot topics, admin isolation, recovery and forward rollback', async t => {
  const split=mode==='HTTPS split'||mode==='isolated';
  const pinned=mode==='source'||mode==='isolated';
  const agentHost=mode==='isolated'?'dinqor-agent.fixture-target.workers.dev':'agent.test';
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
  if (pinned) {
    await config.save({revision:0,values:{CORS_ALLOWED_ORIGINS:origin,GATEWAY_RATE_LIMIT_ENABLED:'true',
      GATEWAY_MAINTENANCE_SERVICES:JSON.stringify({agent:{upstreamUrlOverride:'https://retired.example'}})},reset:[]},1);
  } else await publish(0,origin);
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
  const agentEnv={JWT_SECRET:base.JWT_SECRET,DB:conversations.binding,INTERNAL_SERVICE_TOKEN:'fixture-agent',
    CORE_SERVICE_TOKEN:'fixture-core',...(split ? {CORE_SERVICE_URL:'https://core.test'} : {CORE_SERVICE:coreBinding})};
  const agentBinding=binding(agent,'agent',agentEnv);
  let offline=false, centerCalls=0, loseAck=true;
  const hops=[];
  t.mock.method(globalThis,'fetch',async (input,init)=>{
    const req = new Request(input,init), url = new URL(req.url);
    if (split && ['https://'+agentHost,'https://core.test'].includes(url.origin)) {
      const toCore=url.hostname==='core.test';
      assert.equal(req.headers.get('x-dinqor-service-token'),toCore?'fixture-core':'fixture-agent');
      if (mode==='isolated' && !toCore) assert.equal(req.redirect,'manual');
      hops.push(url.hostname+url.pathname);
      const reply=await (toCore?coreBinding:agentBinding).fetch(req);
      if (url.pathname.endsWith('/charge-tokens') && reply.ok && loseAck) {
        loseAck=false;
        throw Error('ack lost after commit');
      }
      return reply;
    }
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
    ...(split ? {AGENT_SERVICE_URL:'https://'+agentHost} : {AGENT_SERVICE:agentBinding}),
    ...(pinned?{AGENT_WRITER_MODE:mode}:{}),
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
  if (split) {
    assert.ok(hops.includes(agentHost+'/api/agent/conversations/313'));
    conversations.sqlite.exec("INSERT INTO agent_conversation(id,user_id,title) VALUES(314,1,'not owned')");
    await call('/api/agent/conversations/314',{token,expected:404});
    const auth=new CoreAuthMapper(agentEnv);
    assert.equal(await auth.resolveActiveUser(token),2);
    const models=new CoreModelGatewayMapper(agentEnv);
    const [a,b]=await Promise.all([models.candidates(),models.candidates()]);
    assert.deepEqual(a,b);
    assert.equal(hops.filter(path=>path==='core.test/internal/agent/model-config').length,1);
    users.sqlite.exec(`INSERT INTO sys_user_points(user_id,balance) VALUES(2,10000)
      ON CONFLICT(user_id) DO UPDATE SET balance=10000;
      INSERT INTO billing_model_price(model,input_milli_per_1k_token,output_milli_per_1k_token,billing_mode,milli_per_request)
      VALUES('fixture-image',0,0,'REQUEST',1250)`);
    const billing=new CoreAgentBillingMapper(agentEnv);
    const charge={userId:2,bizType:'blog-agent-illustration',bizKey:'fixture-call-313',model:'fixture-image',
      inputTokens:0,outputTokens:0,cachedTokens:0};
    assert.equal(await billing.ensureAvailable(2),true);
    await assert.rejects(billing.chargeTokens(charge),/ack lost after commit/);
    await billing.chargeTokens(charge);
    assert.equal(users.sqlite.prepare('SELECT balance FROM sys_user_points WHERE user_id=2').get().balance,8750);
    assert.equal(users.sqlite.prepare("SELECT count(*) n FROM points_ledger WHERE biz_key='fixture-call-313'").get().n,1);
  }
  if(pinned) {
    const created=await call('/api/agent/conversations',{token,method:'POST',body:{content:'single fixture write'}});
    assert.equal((await call('/api/agent/conversations/'+created.conversation.id,{token})).conversation.title,'single fixture write');
    assert.equal(conversations.sqlite.prepare('SELECT count(*) n FROM agent_conversation WHERE user_id=2 AND title=?').get('single fixture write').n,1);
    if(split) assert.equal(hops.filter(p=>p===agentHost+'/api/agent/conversations').length,1);
    await call('/api/admin/services/agent/governance',{manage:true,token:operator,method:'PUT',
      body:{upstreamUrlOverride:'https://retired.example'},expected:409});
    assert.equal(centerCalls,before);
  }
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
  if (split) {
    await call('/api/auth/logout',{token,method:'POST',body:{}});
    assert.equal(await new CoreAuthMapper(agentEnv).resolveActiveUser(token),null);
    const beforeLogoutReplay=hops.length;
    await call('/api/agent/conversations/313',{token,expected:401});
    assert.equal(hops.length,beforeLogoutReplay);
  }
});

test('AdminAuthV1 private login, current role, refresh, revocation and route boundaries with business Gateway down', async t=>{
  const {handleAdminAuth}=await import('../services/core/.test-build/index.js');
  const users=testD1(new URL('../services/core/migrations/',import.meta.url));
  t.after(()=>users.close());
  const origin='https://management.example';
  const env={DB:users.binding,JWT_SECRET:'offline-identity-fixture-only-not-production',
    AUTH_PASSWORD_PEPPER:'offline-admin-pepper-fixture-not-production',
    UPSTASH_REDIS_REST_URL:'https://redis.test',UPSTASH_REDIS_REST_TOKEN:'fixture'};
  const password='offline-login-fixture';
  const hash=await hashPassword(password,env.AUTH_PASSWORD_PEPPER);
  for (const [id,name,role] of [[1,'operator','ADMIN'],[2,'reader','USER']]) {
    users.sqlite.prepare('INSERT INTO sys_user(id,username,role,password,phone_hash,phone_masked) VALUES (?,?,?,?,?,?)')
      .run(id,name,role,hash,`fixture-${id}`,'138****0000');
  }
  t.mock.method(globalThis,'fetch',async(input,init)=>{
    const req=new Request(input,init);const url=new URL(req.url);
    assert.equal(url.origin,'https://redis.test');
    const commands=await req.json();const result=cmd=>({result:cmd[0]==='GET'?null:1});
    return Response.json(url.pathname==='/pipeline'?commands.map(result):result(commands));
  });
  const coreAuth=workerWithAdminSettings({fetch:handleAdminAuth},'core');
  const legacy=t.mock.fn(async()=>{throw Error('business Gateway down');});
  const edgeEnv={ADMIN_SITE_ORIGIN:origin,ADMIN_RATE_LIMITER:{async limit(){return {success:true};}},
    ADMIN_AUTH_SERVICE:{fetch:req=>coreAuth.fetch(req,env)},ADMIN_INGRESS:{fetch:legacy}};
  const call=async(path,expected,body,token)=>{
    const req=new Request('https://edge.test/api/auth/'+path,{method:body?'POST':'GET',headers:{origin,'content-type':'application/json',
      ...(token?{authorization:'Bearer '+token}:{})},body:body?JSON.stringify(body):undefined});
    const res=await edge.fetch(req,edgeEnv);assert.equal(res.status,expected,`${path}: ${res.status}`);
    assert.equal(res.headers.get('x-admin-auth-route'),'private-v1');
    return (await res.json()).data;
  };
  const bad=await call('login',403,{account:'reader',password,type:'password'});
  assert.equal(bad,null);
  const session=await call('login',200,{account:'operator',password,type:'password'});
  assert.equal(session.userInfo.role,'ADMIN');
  assert.equal((await call('me',200,null,session.accessToken)).role,'ADMIN');
  const fresh=await call('refresh',200,{refreshToken:session.refreshToken});
  assert.equal(fresh.userInfo.role,'ADMIN');
  users.sqlite.exec("UPDATE sys_user SET role='USER' WHERE id=1");
  await call('me',403,null,fresh.accessToken);
  assert.equal(await call('validate',200,null,fresh.accessToken),false);
  await call('refresh',401,{refreshToken:fresh.refreshToken});
  users.sqlite.exec("UPDATE sys_user SET role='ADMIN' WHERE id=1");
  await call('logout',200,{},fresh.accessToken);
  await call('me',401,null,fresh.accessToken);
  assert.equal(legacy.mock.callCount(),0);
  for (const path of ['/api/admin/system-logs','/api/auth/register','/internal/admin/diagnostics']) {
    assert.equal((await handleAdminAuth(new Request('https://test'+path),env)).status,404);
  }
  assert.equal((await core.fetch(new Request('https://test/api/auth/me'),env,{waitUntil(){}})).status,401);
});

test('cluster bootstrap moves the five managed Agent probes together, then restores the original registry',async t=>{
  const {handleClusterBootstrapRequest}=await import('../services/gateway/.test-build/cluster-control.js');
  const {D1ServiceRegistryMapper}=await import('../services/core/.test-build/mappers/d1-service-registry-mapper.js');
  const {ServiceRegistryService}=await import('../services/core/.test-build/services/service-registry-service.js');
  const {agentProbePaths,sourceAgentOrigin}=await import('../packages/runtime/src/agent-topology.ts');
  const db=testD1(new URL('../services/core/migrations/',import.meta.url));
  t.after(()=>db.close());
  const origin='https://dinqor-agent.fixture-target.workers.dev';
  const repo=new D1ServiceRegistryMapper(db.binding),allowed=new Set(),sync=[],probe=[];
  const handler=async req=>{
    const url=new URL(req.url),body=req.body?await req.json():{};
    let data={revision:1,values:{}};
    if(url.pathname==='/internal/admin/bootstrap-runtime-settings' && body.mergeCsv) {
      for(const host of body.mergeCsv.SERVICE_REGISTRY_ALLOWED_HOSTS) allowed.add(host);
    }
    if(url.pathname==='/internal/admin/services/auto-register') {
      const registry=new ServiceRegistryService(repo,{async check(target){
        probe.push(target);return {success:true,httpStatus:200,latencyMs:1,reason:'ok'};
      }},[...allowed].join(','));
      data=await registry.autoRegister(body.entries,1);
    }
    if(url.hostname!=='core.internal') sync.push([url.origin,url.pathname,req.redirect]);
    return Response.json({code:200,data});
  };
  t.mock.method(globalThis,'fetch',async(input,init)=>handler(new Request(input,init)));
  const bound={AGENT_SERVICE:{fetch:handler}};
  const env={CORE_SERVICE:{fetch:handler},CLUSTER_INTERNAL_SECRET:'synthetic-cluster-test-only-secret-0001'};
  for(const invalid of [{AGENT_WRITER_MODE:'isolated',...bound,AGENT_SERVICE_URL:origin},
    {AGENT_WRITER_MODE:'isolated',AGENT_SERVICE_URL:sourceAgentOrigin},{AGENT_WRITER_MODE:'source'},
    {AGENT_WRITER_MODE:'stale'},{AGENT_WRITER_MODE:'isolated',AGENT_SERVICE_URL:'https://dinqor-agent-staging.fixture-target.workers.dev'}]) {
    assert.equal((await handleClusterBootstrapRequest(1,{...env,...invalid})).status,503);
  }
  assert.equal((await repo.list()).length,0);
  assert.equal(sync.length,0);
  for(const [settings,active,transport] of [[bound,sourceAgentOrigin,'https://agent.internal'],
    [{AGENT_WRITER_MODE:'isolated',AGENT_SERVICE_URL:origin},origin,origin],
    [{...bound,AGENT_WRITER_MODE:'source',AGENT_PREVIOUS_ORIGIN:origin},sourceAgentOrigin,'https://agent.internal']]) {
    probe.length=sync.length=0;
    const result=await handleClusterBootstrapRequest(1,{...env,...settings});
    assert.equal(result.status,200);
    const report=(await result.json()).data;
    assert.equal(report.syncResults.agent,'ok');
    assert.equal(report.services.agent.status,'ok');
    if(settings.AGENT_WRITER_MODE) {
      assert.equal(report.registry.moved.length,5);
      assert.equal(report.registry.verified.length,5);
      assert.deepEqual(report.registry.review,[]);
    }
    assert.deepEqual(sync,[[transport,'/internal/admin/shared-runtime-settings','manual'],
      [transport,'/internal/admin/bootstrap-runtime-settings','manual']]);
    const records=await repo.list();
    assert.equal(agentProbePaths.size,5);
    for(const [name,path] of agentProbePaths){
      assert.equal(records.find(row=>row.name===name).healthUrl,active+path);
      assert.ok(probe.includes(active+path));
    }
  }
  const edited=(await repo.list()).find(row=>row.name==='dinqor-storage');
  await repo.save(edited.id,{...edited,lifecycle:'paused',healthUrl:sourceAgentOrigin+'/operator'},edited.revision,2,new Date().toISOString());
  const partial=await handleClusterBootstrapRequest(1,{...env,AGENT_WRITER_MODE:'isolated',AGENT_SERVICE_URL:origin});
  assert.equal(partial.status,503);
  assert.equal((await repo.find(edited.id)).healthUrl,sourceAgentOrigin+'/operator');
});
