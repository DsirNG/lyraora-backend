import assert from 'node:assert/strict';
import test from 'node:test';
import {flushGatewayTraffic,recordGatewayTraffic} from '../.test-build/cluster-control.js';

const base='https://dinqor-admin-logs.fixture.workers.dev';
const sample={service:'core',method:'POST',routePattern:'/api/auth/login',status:503,latencyMs:1500,traceId:crypto.randomUUID(),
  path:'/api/auth/login?private',userId:1234,userAgent:'private',clientIp:'private',message:'private',requestId:'private'};

test('sends only sampled templates directly to Admin even if Core is down',async t=>{
  const received=[];
  const env={ADMIN_LOG_URL:base,LOG_WRITER_TOKEN:'w'.repeat(40),CORE_SERVICE_TOKEN:'core',
    CORE_SERVICE:{async fetch(req){received.push(await req.json());throw Error('offline');}}};
  const calls=t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(url,base+'/internal/v1/logs/ingest');assert.equal(init.redirect,'manual');
    assert.equal(init.headers['x-dinqor-service-token'],env.LOG_WRITER_TOKEN);
    return Response.json({code:200});
  });
  for(let i=0;i<25;i++) recordGatewayTraffic({...sample,traceId:'private'},env);
  recordGatewayTraffic({...sample,routePattern:'/api/auth/real-person'},env);
  await flushGatewayTraffic(env);
  assert.equal(received[0].buckets[0].requests,26);
  assert.equal(received[0].logs.length,0);
  const [url,init]=calls.mock.calls[0].arguments;
  assert.equal(url,base+'/internal/v1/logs/ingest');assert.equal(init.redirect,'manual');
  assert.equal(init.headers['x-dinqor-service-token'],env.LOG_WRITER_TOKEN);
  assert.doesNotMatch(init.body,/private|1234|real-person|clientIp|userId|userAgent|message|requestId/);
  assert.equal(JSON.parse(init.body).entries.length,8);
  calls.mock.mockImplementation(async()=>{throw Error('offline');});
  recordGatewayTraffic(sample,env);await flushGatewayTraffic(env);
  assert.equal(received[1].logs.length,0);
  recordGatewayTraffic(sample,env);await flushGatewayTraffic({...env,ADMIN_LOG_URL:'https://unapproved.invalid'});
  assert.equal(calls.mock.callCount(),2);
  assert.equal(received[2].logs.length,0);
});
