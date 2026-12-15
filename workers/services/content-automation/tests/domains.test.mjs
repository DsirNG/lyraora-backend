import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { D1DomainMapper } from '../.test-build/mappers/d1-domain-mapper.js';
import { DomainService, parseDomain } from '../.test-build/services/domain-service.js';
import { handleDomainRequest } from '../.test-build/controllers/domain-controller.js';
const input = { name:'dinqor.qd.je',registrar:'DigitalPlat',expiresOn:'2027-12-02',renewalOn:'2027-08-04',recipient:'owner@example.test',renewalUrl:'https://dashboard.digitalplat.org/domains',notes:'Free renewal',enabled:true };
function setup(t,send=async()=>true) {
  const sql = new DatabaseSync(':memory:');
  t.after(()=>sql.close());
  sql.exec(readFileSync(new URL('../migrations/0019_managed_domains.sql',import.meta.url),'utf8'));
  sql.exec(readFileSync(new URL('../migrations/0020_domain_providers.sql',import.meta.url),'utf8'));
  const db = { prepare(query) { let args=[]; const statement={ bind(...values){args=values;return statement;},async all(){return {results:sql.prepare(query).all(...args)};},async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}};}};return statement;} };
  const mapper=new D1DomainMapper(db);
  return {mapper,service:new DomainService(mapper,{send})};
}
test('admin permission is required before reads or mutations',async t=>{
  const {service}=setup(t);
  for(const [headers,status] of [[{},401],[{'x-user-id':'42','x-user-role':'USER'},403]]) {
    for(const method of ['GET','POST','PUT','DELETE']) {
      const suffix=['PUT','DELETE'].includes(method)?'/00000000-0000-0000-0000-000000000001':'';
      const response=await handleDomainRequest(new Request('https://test/api/admin/domains'+suffix,{method,headers}),service);
      assert.equal(response.status,status);
    }
  }
});
test('opening date is honored, concurrent cron claims once, renewal update resets delivery',async t=>{
  const sent=[];
  const {service,mapper}=setup(t,async(...args)=>{sent.push(args);return true;});
  const {id}=await service.save(undefined,input);
  await service.processDue(new Date('2027-08-04T00:59:59Z'));
  assert.equal(sent.length,0);
  await Promise.all([service.processDue(new Date('2027-08-04T01:00:00Z')),service.processDue(new Date('2027-08-04T01:00:00Z'))]);
  assert.equal(sent.length,1);
  assert.match(sent[0][2],/2027-12-02/);
  const row=(await mapper.list())[0];
  assert.equal(row.status,'SENT');
  await assert.rejects(service.save(id,{...input,revision:2}),/记录/);
  await service.save(id,{...input,revision:1,expiresOn:'2028-12-02',renewalOn:'2028-08-04'});
  assert.equal((await mapper.list())[0].status,'PENDING');
  await service.processDue(new Date('2027-09-01T01:00:00Z'));
  assert.equal(sent.length,1);
});
test('downtime catches up and failures exhaust bounded retries',async t=>{
  const {service,mapper}=setup(t,async()=>false);
  await service.save(undefined,input);
  for(const time of ['2027-08-06T01:00:00Z','2027-08-06T01:05:00Z','2027-08-06T01:15:00Z','2027-08-06T02:00:00Z']) await service.processDue(new Date(time));
  const row=(await mapper.list())[0];
  assert.equal(row.status,'FAILED');assert.equal(row.attempts,3);
});
test('stale claims recover and in-flight edits are rejected',async t=>{
  const {service,mapper}=setup(t);
  const {id}=await service.save(undefined,input);
  await mapper.claim('2027-08-04T01:00:00.000Z');
  await assert.rejects(service.save(id,{...input,revision:1}),/正在发送/);
  await assert.rejects(service.remove(id,1),/正在发送/);
  await service.processDue(new Date('2027-08-04T01:10:01Z'));
  assert.equal((await mapper.list())[0].status,'SENT');
});
test('invalid calendar dates, unsafe links and duplicate domains fail',async t=>{
  for(const change of [{renewalOn:'2027-02-30'},{renewalOn:'2028-01-01'},{renewalUrl:'javascript:alert(1)'},{recipient:'bad\n@example.test'}]) assert.throws(()=>parseDomain({...input,...change}));
  const {service}=setup(t);
  await service.save(undefined,input);
  await assert.rejects(service.save(undefined,input),/域名重复/);
});
test('batch save deduplicates, skips existing domains and validates names',async t=>{
  const {service,mapper}=setup(t);
  const unauth=await handleDomainRequest(new Request('https://test/api/admin/domains/batch',{method:'POST'}),service);
  assert.equal(unauth.status,401);
  await service.save(undefined,input);
  const headers={'x-user-id':'1','x-user-role':'ADMIN'};
  const bad=await handleDomainRequest(new Request('https://test/api/admin/domains/batch',{
    method:'POST',headers,body:JSON.stringify({...input,names:['valid.cc.cd','bad domain']}),
  }),service);
  assert.equal(bad.status,400);
  const res=await handleDomainRequest(new Request('https://test/api/admin/domains/batch',{
    method:'POST',headers,body:JSON.stringify({...input,names:['DINQOR.QD.JE','inqor.cc.cd','dinqor.cc.cd','inqor.cc.cd']}),
  }),service);
  assert.equal(res.status,200);
  const payload=await res.json();
  assert.deepEqual(payload.data.created,['inqor.cc.cd','dinqor.cc.cd']);
  assert.deepEqual(payload.data.skipped,['dinqor.qd.je']);
  assert.equal(payload.data.createdCount,2);
  assert.equal(payload.data.skippedCount,1);
  assert.equal((await mapper.list()).length,3);
});
