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
