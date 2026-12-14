import assert from 'node:assert/strict';
import test from 'node:test';
import {testD1} from '../../../scripts/test-d1.mjs';
import worker from '../.test-build/index.js';
import {D1LogStore} from '../.test-build/mappers/d1-log-store.js';

const writer='w'.repeat(40), operator='o'.repeat(40);
const entry = (status=503)=>({occurredAt:new Date().toISOString(),method:'POST',service:'core',route:'/api/auth/login',
  traceId:crypto.randomUUID(),latencyMs:1700,status,clientIp:'private',userId:1337,userAgent:'private',message:'private'});
const batch = (...entries)=>({batch:crypto.randomUUID(),entries});
function fixture(t){
  const db=testD1(new URL('../migrations/',import.meta.url));t.after(()=>db.close());
  const env={DB:db.binding,LOG_WRITER_TOKEN:writer,LOG_OPERATOR_TOKEN:operator};
  const request=(action,body,token=action==='ingest'?writer:operator,role='ADMIN')=>worker.fetch(new Request('https://test/internal/v1/logs/'+action,{
    method:'POST',headers:{'x-dinqor-service-token':token,'x-user-id':'2','x-user-role':role},body:JSON.stringify(body),
  }),env);
  return {db,env,request};
}

test('operator and writer credentials cannot substitute for each other; no direct browser access',async t=>{
  const {request,env,db}=fixture(t);
  assert.equal((await request('ingest',batch(entry()),operator)).status,401);
  for(const action of ['list','clear']) {
    assert.equal((await request(action,{},writer)).status,401);
    assert.equal((await request(action,{},operator,'USER')).status,403);
    assert.equal((await request(action,{},'')).status,401);
  }
  assert.equal((await worker.fetch(new Request('https://test/api/admin/system-logs'),env)).status,404);
  assert.equal((await request('ingest',batch({...entry(),route:'/api/auth/login?token=private'}))).status,400);
  assert.equal((await request('ingest',{oversize:'x'.repeat(8193)})).status,400);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM log_sample').get().n,0);
  env.LOG_WRITER_TOKEN=operator;
  assert.equal((await request('list',{})).status,503);
});

test('enforces idempotency, redaction, bounded minute sampling and filters across isolates',async t=>{
  const {request,db}=fixture(t);
  const fixtureBatch=batch(entry(),{...entry(403),traceId:'private'});
  assert.equal((await (await request('ingest',fixtureBatch)).json()).data.accepted,2);
  assert.equal((await (await request('ingest',fixtureBatch)).json()).data.accepted,0);
  const placed=await (await request('ingest',batch(...Array.from({length:8},()=>entry())))).json();
  assert.equal(placed.data.accepted,6);
  assert.equal((await (await request('ingest',batch(entry()))).json()).data.accepted,0);
  const {data}=await (await request('list',{statusGroup:'4xx',keyword:'login'})).json();
  assert.equal(data.records.length,1);assert.equal(data.records[0].traceId,'');
  assert.deepEqual(data.summary,{total:8,errorCount:7,warnCount:1,slowCount:8});
  assert.equal(data.total,1);assert.equal(data.sampled,true);
  assert.doesNotMatch(JSON.stringify(db.sqlite.prepare('SELECT * FROM log_sample').all()),/private/);
  assert.equal((await request('clear',{olderThanHours:0})).status,400);
  assert.equal((await (await request('clear',{})).json()).data.deleted,8);
});

test('retention, read budget, UTC reset and failure never map to an empty success',async t=>{
  const {request,env,db}=fixture(t);
  const store=new D1LogStore(db.binding);
  const old={...entry(),occurredAt:'2020-01-01T00:00:00.000Z'};
  for(let m=0;m<380;m++) await store.save(crypto.randomUUID(),Array(8).fill(old),m);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM log_sample').get().n,3000);
  await worker.scheduled({},env);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM log_sample').get().n,0);
  const day=Math.floor(Date.now()/86400000);
  db.sqlite.prepare('INSERT INTO log_read_budget VALUES (1,?,200)').run(day);
  assert.equal((await request('list',{})).status,429);
  db.sqlite.exec('UPDATE log_read_budget SET day=day-1');
  assert.equal((await request('list',{})).status,200);
  env.DB={prepare(){throw Error('quota');}};
  assert.equal((await request('ingest',batch(entry()))).status,503);
  assert.equal((await request('list',{})).status,503);
});
