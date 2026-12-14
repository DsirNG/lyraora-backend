import assert from 'node:assert/strict';
import test from 'node:test';
import { testD1 } from '../../../scripts/test-d1.mjs';
import gateway from '../.test-build/index.js';
import { resolveGatewayDynamicConfig, syncGatewayPolicy } from '../.test-build/cluster-control.js';

function setup(t) {
  const db = testD1(new URL('../migrations/', import.meta.url));
  t.after(() => db.close());
  const policy = { scope: 'gateway', enabled: true, revision: 5, values: {
    CORS_ALLOWED_ORIGINS: 'https://workspace.example', GATEWAY_RATE_LIMIT_ENABLED: 'true',
    GATEWAY_MAINTENANCE_SERVICES: '{"agent":true}', OTHER_FIELD: 'excluded',
  } };
  const fetch = t.mock.fn(async () => Response.json({data:policy}));
  const env = { GATEWAY_CONFIG_DB: db.binding, GATEWAY_CONFIG_MODE: 'mirror', CORE_SERVICE: {fetch}, CORE_SERVICE_TOKEN: 'test' };
  return { db, policy, env, fetch };
}

test('cold Gateway serves replicated policy without contacting control plane', async t => {
  const {db, env, fetch} = setup(t);
  await gateway.scheduled({}, env);
  assert.equal(fetch.mock.callCount(), 1);
  assert.doesNotMatch(db.sqlite.prepare('SELECT policy FROM gateway_policy').get().policy, /excluded/);
  env.GATEWAY_CONFIG_MODE = 'local';
  fetch.mock.mockImplementation(async () => { throw Error('offline'); });
  const res = await gateway.fetch(new Request('https://gateway.test/healthz', {headers:{Origin:'https://workspace.example'}}), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://workspace.example');
  assert.equal((await resolveGatewayDynamicConfig(env)).governance.agent.maintenance, true);
  assert.equal(fetch.mock.callCount(), 1);
  await assert.rejects(gateway.scheduled({}, env));
  assert.equal((await resolveGatewayDynamicConfig({...env, GATEWAY_CONFIG_DB:{...db.binding}})).revision, 5);
});

test('missing or expired local policy fails closed without remote reads', async t => {
  const {db, env, fetch} = setup(t);
  env.GATEWAY_CONFIG_MODE = 'local';
  const read = () => gateway.fetch(new Request('https://gateway.test/readyz'), env);
  assert.equal((await read()).status, 503);
  db.sqlite.exec(`INSERT INTO gateway_policy VALUES(1,2,'{}',0)`);
  assert.equal((await read()).status, 503);
  assert.equal(fetch.mock.callCount(), 0);
});

test('duplicate publication is safe and invalid or out-of-order sync cannot clobber active policy', async t => {
  const {db, env, policy} = setup(t);
  await syncGatewayPolicy(env);
  await syncGatewayPolicy(env);
  policy.values.GATEWAY_RATE_LIMIT_ENABLED = 'false';
  await assert.rejects(syncGatewayPolicy(env));
  policy.revision--;
  await assert.rejects(syncGatewayPolicy(env));
  policy.revision = 6;
  policy.values.GATEWAY_MAINTENANCE_SERVICES = 'not-json';
  await assert.rejects(syncGatewayPolicy(env));
  assert.equal(db.sqlite.prepare('SELECT revision FROM gateway_policy').get().revision, 5);
});

test('policy outage exposes only readable failure to exact production workspaces', async t => {
  const {env, fetch} = setup(t);
  env.GATEWAY_CONFIG_MODE = 'local';
  env.CORS_ALLOWED_ORIGINS = '*';
  const read = (origin, method, desired = 'POST') => gateway.fetch(new Request('https://gateway.test/api/auth/login', {
    method, headers: {origin, 'access-control-request-method': desired, 'access-control-request-headers':'content-type'},
  }), env);
  const origin = 'https://xiaod.dpdns.org';
  const options = await read(origin, 'OPTIONS');
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('access-control-allow-origin'), origin);
  assert.equal(options.headers.has('access-control-max-age'), false);
  assert.equal((await read(origin,'OPTIONS','TRACE')).status,503);
  const failure = await read(origin, 'POST');
  assert.equal(failure.status, 503);
  assert.equal((await failure.json()).code, 503);
  assert.equal(failure.headers.get('access-control-allow-origin'), origin);
  assert.match(failure.headers.get('vary'), /Origin/);
  assert.ok(failure.headers.get('x-trace-id'));
  for (const bad of ['null', origin + '.invalid','https://dinqor-admin.pages.dev','http://localhost:3000']) {
    const res = await read(bad, 'OPTIONS');
    assert.equal(res.status, 503);
    assert.equal(res.headers.has('access-control-allow-origin'), false);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('a D1 read failure can use only verified policy from the authenticated Core binding', async t => {
  const {env,fetch,policy}=setup(t);
  env.GATEWAY_CONFIG_MODE='local';
  env.GATEWAY_CONFIG_DB={prepare:()=>({async first(){throw Error('D1 unavailable');}})};
  const url='https://gateway.test/healthz';
  const request=()=>gateway.fetch(new Request(url,{headers:{Origin:'https://workspace.example'}}),env);
  const ready=await request();
  assert.equal(ready.status,200);
  assert.equal(ready.headers.get('access-control-allow-origin'),'https://workspace.example');
  assert.equal((await resolveGatewayDynamicConfig(env)).governance.agent.maintenance,true);
  assert.equal(fetch.mock.callCount(),1);
  const upstream=fetch.mock.calls[0].arguments[0];
  assert.equal(new URL(upstream.url).pathname,'/internal/admin/cluster-settings/gateway');
  assert.equal(upstream.headers.get('x-dinqor-service-token'),'test');
  let now=Date.now()+16000; t.mock.method(Date,'now',()=>now);
  policy.revision=4;
  assert.equal((await request()).status,503);
  assert.equal((await request()).status,503);
  assert.equal(fetch.mock.callCount(),2); // One failed read, then short backoff.
  now+=6000;
  policy.revision=5;policy.values.GATEWAY_MAINTENANCE_SERVICES='{}';
  assert.equal((await request()).status,503);
  now+=6000;policy.revision=6;policy.enabled=false;
  assert.equal((await request()).status,503);
  now+=6000;fetch.mock.mockImplementation(async()=>Response.json({}, {status:503}));
  assert.equal((await request()).status,503);
});

test('no HTTPS fallback or unverified policy on a local D1 outage',async t=>{
  const {env,fetch}=setup(t);
  const broken={prepare:()=>({async first(){throw Error('offline');}})};
  env.GATEWAY_CONFIG_MODE='local';env.GATEWAY_CONFIG_DB=broken;
  await assert.rejects(resolveGatewayDynamicConfig({...env,CORE_SERVICE:undefined,CORE_SERVICE_URL:'https://core.example'}));
  await assert.rejects(resolveGatewayDynamicConfig({...env,CORE_SERVICE_TOKEN:undefined}));
  assert.equal(fetch.mock.callCount(),0);
  fetch.mock.mockImplementation(async()=>Response.json({data:{scope:'gateway',enabled:true,revision:1,values:{}}}));
  await assert.rejects(resolveGatewayDynamicConfig({...env,GATEWAY_CONFIG_DB:{...broken}}));
  assert.equal(fetch.mock.callCount(),1);
});

test('legacy workspace wildcard only permits canonical HTTPS sites on both policy paths', async t=>{
  for (const offline of [false,true]) {
    const {env,policy}=setup(t);
    policy.values.CORS_ALLOWED_ORIGINS='*,https://other.example,null';
    env.GATEWAY_CONFIG_MODE='local';
    if (offline) env.GATEWAY_CONFIG_DB={prepare:()=>({async first(){throw Error('quota');}})};
    else await syncGatewayPolicy(env);
    for (const origin of ['https://xiaod.dpdns.org','https://other.example','https://untrusted.invalid','https://dinqor-admin.pages.dev','https://xiaod.dpdns.org.invalid','null','*']) {
      const valid=['https://xiaod.dpdns.org','https://other.example'].includes(origin);
      for (const method of ['OPTIONS','GET']) {
        const res=await gateway.fetch(new Request('https://gateway.test/healthz',{method,headers:{origin,'access-control-request-method':'GET'}}),env);
        assert.equal(res.status,valid?(method==='OPTIONS'?204:200):403);
        assert.equal(res.headers.get('access-control-allow-origin'),valid?origin:null);
        assert.equal(res.headers.get('access-control-allow-credentials'),valid?'true':null);
      }
    }
  }
});
