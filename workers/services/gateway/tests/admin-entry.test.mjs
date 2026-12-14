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
