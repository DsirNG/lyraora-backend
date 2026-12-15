import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { D1BillingMapper } from '../.test-build/mappers/d1-billing-mapper.js';
import { BillingService } from '../.test-build/services/billing-service.js';
import { handleBillingRequest } from '../.test-build/billing.js';
function fixture() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(dir).filter(f=>f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(file,dir),'utf8'));
  sql.exec("INSERT INTO sys_user(id,username) VALUES(1,'one'),(2,'two'); INSERT INTO sys_user_points(user_id,balance) VALUES(1,10000),(2,5000)");
  const db = {
    prepare(query) {
      let args=[];
      const stmt={bind(...values){args=values;return stmt;},
        async first(){return sql.prepare(query).get(...args)??null;},
        async all(){return {results:sql.prepare(query).all(...args)};},
        async run(){const row=sql.prepare(query).run(...args);return {success:true,meta:{changes:Number(row.changes)}};}};
      return stmt;
    },
    async batch(stmts){sql.exec('BEGIN');try{const rows=[];for(const s of stmts) rows.push(await s.run());sql.exec('COMMIT');return rows;}catch(e){sql.exec('ROLLBACK');throw e;}}
  };
  return {sql,db,billing:new D1BillingMapper(db),service:new BillingService(new D1BillingMapper(db))};
}

const admin = async () => ({id:1,role:'ADMIN'});
const call = (service, path, body, method='POST') => handleBillingRequest(new Request('https://core.test'+path, {
  method, ...(body === undefined ? {} : {body:JSON.stringify(body),headers:{'content-type':'application/json'}}),
}), {}, service, admin);
const save = (service, body) => call(service,'/api/admin/billing/model-prices/image',body,'PUT');
const charge = (service,key,usage={}) => call(service,'/internal/agent/billing/charge-tokens',{
  userId:1,bizType:'blog-agent-illustration',bizKey:key,model:'image',inputTokens:0,outputTokens:0,cachedTokens:0,...usage,
});

test('request pricing persists, appears in both APIs, and charges once regardless of usage',async(t)=>{
  const {sql,service}=fixture(); t.after(()=>sql.close());
  const saved=await save(service,{billingMode:'REQUEST',milliPerRequest:1250});
  assert.equal(saved.status,200);
  assert.equal((await saved.json()).data.milliPerRequest,1250);
  const list=await call(service,'/api/admin/billing/model-prices',undefined,'GET');
  assert.equal((await list.json()).data[0].billingMode,'REQUEST');
  const prices=await call(service,'/api/points/prices',undefined,'GET');
  assert.equal((await prices.json()).data.models.image.milliPerRequest,1250);
  assert.equal((await charge(service,'first')).status,200);
  assert.equal((await charge(service,'first')).status,200);
  assert.equal((await charge(service,'second',{inputTokens:99999,outputTokens:88888})).status,200);
  const rows=sql.prepare('SELECT amount,unit_price FROM points_ledger ORDER BY id').all();
  assert.deepEqual(rows.map(r=>r.amount),[1250,1250]);
  assert.equal(rows[0].unit_price,'REQUEST:1250 image');
  assert.equal(await service.balance(1),7500);
});

test('legacy token saves, mode switches, disabled fallback and free requests remain explicit',async(t)=>{
  const {sql,service}=fixture(); t.after(()=>sql.close());
  const saved=await save(service,{inputMilliPer1kToken:50,outputMilliPer1kToken:200});
  assert.equal((await saved.json()).data.billingMode,'TOKEN');
  assert.equal((await charge(service,'no-usage')).status,400);
  await charge(service,'token',{inputTokens:1000,outputTokens:1000});
  assert.equal(await service.balance(1),9750);
  await save(service,{billingMode:'REQUEST',milliPerRequest:0});
  assert.equal((await charge(service,'free')).status,200);
  assert.equal(await service.balance(1),9750);
  await save(service,{billingMode:'REQUEST',milliPerRequest:1000,enabled:false});
  assert.equal((await charge(service,'disabled')).status,400);
  await call(service,'/api/admin/billing/model-prices/image',undefined,'DELETE');
  assert.equal((await charge(service,'deleted')).status,400);
});

test('invalid request rates and modes are rejected without persisting changes',async(t)=>{
  const {sql,service}=fixture(); t.after(()=>sql.close());
  for(const body of [
    {billingMode:'OTHER',milliPerRequest:1}, {billingMode:'REQUEST'},
    ...[-1,0.5,'12',null,Number.MAX_SAFE_INTEGER+1].map(milliPerRequest=>({billingMode:'REQUEST',milliPerRequest})),
  ]) assert.equal((await save(service,body)).status,400,JSON.stringify(body));
  assert.equal(sql.prepare('SELECT count(*) AS n FROM billing_model_price').get().n,0);
});

import {PriceSync} from '../.test-build/services/price-sync.js';
import {parsePrices} from '../.test-build/mappers/official-prices.js';
test('official rates only change approved token prices, preserve request rows, rollback and reject stale prices',async t=>{
 const {sql,db}=fixture();t.after(()=>sql.close());
 const sync=new PriceSync(db);
 const raw='| 模型名称 | 上下文 | 输入单价（元/百万 Tokens） | 输出单价（元/百万 Tokens） | 缓存存储 | 缓存命中（元/百万 Tokens） |\n| GLM-5.3 | 1M | 8 | 28 | 免费 | 2 |\n| GLM-5.4 | 1M | 8 | 28 | 免费 | 2 |';
 assert.equal(parsePrices('GLM',raw).length,2);
 sql.exec(`INSERT INTO billing_model_price(model,billing_mode,milli_per_request,input_milli_per_1k_token,output_milli_per_1k_token) VALUES('glm-5.4','REQUEST',123,0,0),('glm-5.3','TOKEN',0,70,260)`);
 let text=raw;
 t.mock.method(globalThis,'fetch',async url=>new Response(url.includes('bigmodel')?text:''));
 await sync.run();
 const state=await sync.state();assert.equal(state.rows.length,1);const row=state.rows[0];assert.equal(row.current[0],70);
 assert.ok(await sync.change({...row,action:'apply'}));assert.equal((await sync.state()).rows[0].following,1);
 assert.equal(await sync.change({...row,action:'apply'}),false);
 text=raw.replace('| 8 |','| 9 |'); await sync.run();assert.equal((await sync.state()).rows[0].current[0],90);
 text=raw.replace('| 8 |','| 99 |');await sync.run();assert.equal((await sync.state()).rows[0].current[0],90);
 assert.ok(await sync.change({action:'rollback',model:row.model,id:(await sync.state()).history[0].id}));
 assert.equal((await sync.state()).rows[0].current[0],80);
 assert.equal(sql.prepare("select milli_per_request from billing_model_price where model='glm-5.4'").get().milli_per_request,123);
});

test('provider changes drive automatic prices without replacing explicit rates', async t => {
  const {sql, service} = fixture();
  t.after(() => sql.close());
  const list = async () => (await (await call(service, '/api/admin/billing/model-prices', undefined, 'GET')).json()).data;
  sql.exec(`INSERT INTO model_provider(name,base_url,encrypted_api_key,models_json) VALUES
    ('a','https://a.test','','["image"]'),('b','https://b.test','','["image","gpt-5.6-terra"]')`);
  const initial = await list();
  assert.deepEqual(initial.map(row => row.model), ['gpt-5.6-terra', 'image']);
  assert.equal(initial[0].inputMilliPer1kToken, 20);
  assert.equal(initial[1].automatic, true);
  await charge(service, 'auto', {inputTokens: 1000});
  assert.equal(sql.prepare('SELECT amount FROM points_ledger').get().amount, initial[1].inputMilliPer1kToken);
  assert.equal(sql.prepare('SELECT count(*) AS n FROM billing_model_price').get().n, 0);
  await save(service, {billingMode: 'REQUEST', milliPerRequest: 150});
  sql.exec(`UPDATE model_provider SET models_json='["new","image"]'`);
  const [image, added] = await list();
  assert.equal(image.milliPerRequest, 150);
  assert.equal(image.automatic, false);
  assert.equal(added.model, 'new');
  assert.equal(added.automatic, true);
  sql.exec(`UPDATE model_provider SET models_json='["new"]'`);
  assert.equal((await list())[1].listed, false);
  sql.exec(`UPDATE model_provider SET models_json='["image"]'`);
  assert.equal((await list())[0].milliPerRequest, 150);
  await call(service, '/api/admin/billing/model-prices/image', undefined, 'DELETE');
  assert.equal((await list())[0].automatic, true);
});
