import assert from 'node:assert/strict';
import test from 'node:test';
import { routeControlPlane } from '../.test-build/mappers/config-center-mapper.js';

const env = { CONFIG_CENTER_URL:'https://center.example', CONFIG_CENTER_TOKEN:'test-only' };
const request = () => new Request('https://core.example/api/admin/runtime-settings/gateway', {
  method:'PUT', body:'{}', headers:{ 'x-user-id':'7', 'x-user-role':'USER', cookie:'not-forwarded' },
});

test('only verified admin actions are relayed and browser headers stay in Core', async t => {
  const transport = t.mock.method(globalThis, 'fetch', async (input, init) => {
    const sent = new Request(input, init);
    assert.equal(sent.url, 'https://center.example/internal/v1/api/admin/runtime-settings/gateway');
    assert.equal(sent.headers.get('x-user-id'), '42');
    assert.equal(sent.headers.get('cookie'), null);
    assert.equal(sent.redirect, 'manual');
    assert.equal(await sent.text(), '{}');
    return Response.json({code:200});
  });
  assert.equal(await routeControlPlane(new Request('https://core.example/api/auth/me'), env, async () => 42), null);
  assert.equal((await routeControlPlane(request(), env, async () => new Response(null,{status:403}))).status, 403);
  assert.equal(transport.mock.callCount(), 0);
  assert.equal((await routeControlPlane(request(), env, async () => 42)).status, 200);
  assert.equal(transport.mock.callCount(), 1);
});

test('outages never switch writes back to the legacy owner', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('offline'); });
  const prepare = t.mock.fn();
  assert.equal((await routeControlPlane(request(), {...env, DB:{prepare}}, async () => 42)).status, 503);
  assert.equal(prepare.mock.callCount(), 0);
});

test('seed and read-only deployments cannot fork writes; remote read fails closed', async t => {
  const transport = t.mock.method(globalThis,'fetch',async () => Response.json({code:200}));
  const get = () => new Request('https://core.example/internal/admin/cluster-settings/gateway');
  for (const mode of ['seed','readonly','typo']) {
    assert.equal((await routeControlPlane(request(),{...env,CONFIG_CENTER_MODE:mode},async()=>42)).status,503);
  }
  assert.equal(transport.mock.callCount(),0);
  assert.equal((await routeControlPlane(get(),{...env,CONFIG_CENTER_MODE:'readonly'},async()=>42)).status,200);
  assert.equal(transport.mock.callCount(),1);
  assert.equal((await routeControlPlane(get(),{CONFIG_CENTER_MODE:'remote'},async()=>42)).status,503);
});

import { seedConfigCenter } from '../.test-build/mappers/config-center-mapper.js';
import { testD1 } from '../../../scripts/test-d1.mjs';
import { clusterService } from '@dinqor/worker-runtime/settings';

test('scheduled transfer is time-limited and cannot follow redirects with settings', async t => {
  const db = testD1(new URL('../../config-center/migrations/',import.meta.url));
  t.after(()=>db.close());
  const source = {...env, DB:db.binding, RUNTIME_SETTINGS_ENCRYPTION_KEY:Buffer.alloc(32,3).toString('base64'),
    CONFIG_CENTER_MODE:'seed', CONFIG_SEED_UNTIL:String(Date.now()+60000)};
  await clusterService(source,'shared').save({revision:0,values:{STORAGE_SERVICE_URL:'https://storage.example'},reset:[]},3);
  await clusterService(source,'gateway').save({revision:0,values:{CORS_ALLOWED_ORIGINS:'https://workspace.example'},reset:[]},3);
  const send = t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(url,'https://center.example/internal/v1/seed');
    assert.equal(options.redirect,'manual');
    assert.equal(JSON.parse(options.body).audit.length,2);
    return Response.redirect('https://other.example',307);
  });
  await seedConfigCenter({...source,CONFIG_SEED_UNTIL:'0'});
  await seedConfigCenter({...source,CONFIG_CENTER_MODE:'remote'});
  assert.equal(send.mock.callCount(),0);
  await assert.rejects(seedConfigCenter(source),/not verified/);
  assert.equal(send.mock.callCount(),1);
  send.mock.mockImplementation(async()=>Response.json({verified:true}));
  await seedConfigCenter(source);
});
