import assert from 'node:assert/strict';
import test from 'node:test';
import admin from '../.test-build/admin.js';

test('admin origin is deployment-owned, not dependent on dynamic configuration', async () => {
  const env = { ADMIN_SITE_ORIGIN: 'https://admin.example', GATEWAY_CONFIG_MODE:'local', GATEWAY_RATE_LIMITER: { async limit() { return {success:true}; } } };
  const read = (path, origin = env.ADMIN_SITE_ORIGIN) => admin.fetch(new Request('https://admin-api.example' + path, { headers: { origin } }), env);
  assert.equal((await read('/healthz')).status, 200);
  assert.equal((await read('/healthz', 'https://other.example')).status, 403);
  assert.equal((await read('/api/agent/conversations')).status, 404);
  assert.equal((await read('/internal/admin/bootstrap-config')).status, 404);
  const response = await read('/api/admin/services/topology');
  assert.equal(response.status, 401);
  assert.equal(response.headers.get('access-control-allow-origin'), env.ADMIN_SITE_ORIGIN);
  env.ADMIN_SITE_ORIGIN = '*';
  assert.equal((await read('/healthz')).status, 503);
});

import edge from '../.test-build/admin-edge.js';

test('credential-free admin edge uses private ingress and never falls back to public routes', async t => {
  const core = t.mock.fn(async () => Response.json({code:400}, {status:400}));
  const origin = 'https://admin.example';
  const env = { ADMIN_SITE_ORIGIN:origin, CORE_SERVICE_TOKEN:'fixture', CORE_SERVICE:{fetch:core},
    GATEWAY_RATE_LIMITER:{async limit(){return {success:true};}} };
  const ingress = t.mock.fn(req => admin.fetch(req, env));
  const read = path => edge.fetch(new Request('https://edge.example'+path,{headers:{origin}}),{ADMIN_INGRESS:{fetch:ingress}});
  assert.equal((await read('/api/agent/conversations')).status,404);
  assert.equal(ingress.mock.callCount(),0);
  assert.equal((await read('/api/auth/code')).status,400);
  assert.equal(core.mock.calls[0].arguments[0].headers.get('x-dinqor-service-token'),'fixture');
  ingress.mock.mockImplementation(async()=>{throw Error('offline');});
  assert.equal((await read('/api/auth/code')).status,503);
});

test('private admin login stays independent of the business Gateway and never retries a mutation',async t=>{
  const origin='https://admin.example';
  const invoke=t.mock.fn(async()=>Response.json({code:200,data:{}}));
  const legacy=t.mock.fn(async()=>{throw Error('business offline');});
  const limit=t.mock.fn(async()=>({success:true}));
  const env={ADMIN_SITE_ORIGIN:origin,ADMIN_AUTH_SERVICE:{fetch:invoke},ADMIN_INGRESS:{fetch:legacy},ADMIN_RATE_LIMITER:{limit}};
  const login=(site=origin,active=env)=>edge.fetch(new Request('https://admin-gateway.test/api/auth/login',{
    method:'POST',headers:{origin:site,'content-type':'application/json'},body:'{}',
  }),active);
  assert.equal((await login('https://workspace.example')).status,403);
  assert.equal((await login(origin,{...env,ADMIN_RATE_LIMITER:undefined})).status,503);
  limit.mock.mockImplementationOnce(async()=>({success:false}));
  assert.equal((await login()).status,429);
  assert.equal(invoke.mock.callCount(),0);
  const ok=await login();
  assert.equal(ok.status,200);
  assert.equal(ok.headers.get('x-admin-auth-route'),'private-v1');
  assert.equal(ok.headers.get('cache-control'),'no-store');
  assert.equal(invoke.mock.calls[0].arguments[0].headers.has('x-dinqor-service-token'),false);
  invoke.mock.mockImplementation(async()=>{throw Error('Core unavailable');});
  assert.equal((await login()).status,502);
  assert.equal(invoke.mock.callCount(),2);
  assert.equal(legacy.mock.callCount(),0);
  assert.equal((await edge.fetch(new Request('https://admin-gateway.test/api/admin/system-logs'),env)).status,503);
  assert.equal(legacy.mock.callCount(),1);
});
