import test from 'node:test';
import assert from 'node:assert/strict';
import { testD1 } from '../../../scripts/test-d1.mjs';
import center from '../.test-build/index.js';

function fixture(t) {
  const db = testD1(new URL('../migrations/', import.meta.url));
  t.after(() => db.close());
  const env = { DB: db.binding, INTERNAL_SERVICE_TOKEN: 'offline-fixture', RUNTIME_SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') };
  const call = (path, input, headers = {}) => center.fetch(new Request('https://test/internal/v1' + path, {
    headers: {'x-dinqor-service-token':env.INTERNAL_SERVICE_TOKEN, ...headers},
    ...(input ? { method:'PUT', body:JSON.stringify(input) } : {}),
  }), env);
  return { db, call };
}

test('control service restricts routes and requires authenticated Core projection', async t => {
  const {call} = fixture(t);
  assert.equal((await call('/api/admin/users')).status, 404);
  assert.equal((await call('/internal/admin/cluster-settings/gateway', null, {'x-dinqor-service-token':''})).status, 401);
  assert.equal((await call('/api/admin/runtime-settings/gateway')).status, 401);
  assert.equal((await call('/api/admin/runtime-settings/gateway', null, {'x-user-id':'2','x-user-role':'USER'})).status, 403);
});

test('encrypted revision, audit and optimistic concurrency are owned by admin D1', async t => {
  const {db,call} = fixture(t);
  const path = '/api/admin/runtime-settings/gateway';
  const admin = {'x-user-id':'9','x-user-role':'ADMIN'};
  const input = {revision:0, values:{CORS_ALLOWED_ORIGINS:'https://workspace.example'}, reset:[]};
  assert.equal((await call(path, input, admin)).status, 200);
  assert.equal((await call(path, input, admin)).status, 409);
  const {data} = await (await call('/internal/admin/cluster-settings/gateway')).json();
  assert.equal(data.revision, 1);
  assert.deepEqual(data.values, input.values);
  assert.equal(db.sqlite.prepare('SELECT updated_by FROM admin_cluster_settings_audit').get().updated_by, 9);
  assert.doesNotMatch(db.sqlite.prepare('SELECT encrypted_values FROM admin_cluster_settings').get().encrypted_values, /workspace/);
});

import { readTransfer } from '@dinqor/worker-runtime/control-transfer';
import { clusterService } from '@dinqor/worker-runtime/settings';

test('transfer rekeys both domains, preserves interleaved audit and can only verify existing rows', async t => {
  const source = fixture(t), target = fixture(t);
  const from = {DB: source.db.binding, RUNTIME_SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 2).toString('base64')};
  const to = {DB: target.db.binding, RUNTIME_SETTINGS_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString('base64'),
    INTERNAL_SERVICE_TOKEN:'fixture', CONFIG_SEED_UNTIL:String(Date.now()+60000)};
  const store = (scope,revision,values) => clusterService(from,scope).save({revision,values,reset:[]},19);
  await store('gateway',0,{CORS_ALLOWED_ORIGINS:'https://site.example'});
  await store('shared',0,{STORAGE_SERVICE_URL:'https://storage.example'});
  await store('gateway',1,{GATEWAY_RATE_LIMIT_ENABLED:'true'});
  const payload = await readTransfer(from);
  const call = (body,env=to,token='fixture') => center.fetch(new Request('https://center/internal/v1/seed',{
    method:'POST',headers:{'x-dinqor-service-token':token},body:JSON.stringify(body)}),env);
  assert.equal((await call(payload,to,'bad')).status,401);
  assert.equal((await call(payload,{...to,CONFIG_SEED_UNTIL:'0'})).status,404);
  assert.equal((await call({...payload,audit:payload.audit.slice(1)})).status,409);
  const res = await call(payload);
  assert.deepEqual(await res.json(),{verified:true,revisions:[1,2],auditCount:3});
  assert.deepEqual(await readTransfer(to),payload);
  assert.equal((await call(payload)).status,200);
  assert.equal(target.db.sqlite.prepare('SELECT audit_count FROM control_transfer_receipt').get().audit_count,3);
  await assert.rejects(readTransfer({...to,RUNTIME_SETTINGS_ENCRYPTION_KEY:from.RUNTIME_SETTINGS_ENCRYPTION_KEY}));
  const changed = structuredClone(payload);
  changed.snapshots[0].values.STORAGE_SERVICE_URL='https://different.example';
  assert.equal((await call(changed)).status,409);
  assert.deepEqual(await readTransfer(to),payload);
});
