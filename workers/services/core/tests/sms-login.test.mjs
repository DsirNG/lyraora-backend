import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';
import { testD1 } from '../../../scripts/test-d1.mjs';
import { D1SmsLoginMapper } from '../.test-build/mappers/d1-sms-login-mapper.js';
import { SmsLoginService } from '../.test-build/services/sms-login-service.js';
import { AliyunSmsProvider } from '../.test-build/mappers/aliyun-sms-provider.js';
import { handleSmsLoginRequest } from '../.test-build/controllers/sms-login-controller.js';
import { SmsLoginError } from '../.test-build/interfaces/sms-login.js';
import rawCoreWorker from '../.test-build/index.js';
import { workerWithAdminSettings } from "../../../scripts/admin-settings-fixture.mjs";
const core = workerWithAdminSettings(rawCoreWorker, "core");
import { verifyAccessToken } from '../.test-build/auth.js';

const phone='13800138000';
const settings={ALIYUN_PNVS_ENABLED:'true',ALIYUN_PNVS_ACCESS_KEY_ID:'test-access-key',ALIYUN_PNVS_ACCESS_KEY_SECRET:'test-access-secret',
  ALIYUN_PNVS_SIGN_NAME:'test-sign',ALIYUN_PNVS_TEMPLATE_CODE:'100001',ALIYUN_PNVS_PRIVACY_URL:'https://example.test/privacy',
  ALIYUN_PNVS_TERMS_URL:'https://example.test/terms',AUTH_PASSWORD_PEPPER:'test-pepper-with-at-least-32-bytes',JWT_SECRET:'test-jwt-with-at-least-32-bytes-long'};
function setup(t,overrides={}) {
  const db=testD1(new URL('../migrations/',import.meta.url));t.after(()=>db.close());
  let time=Date.UTC(2026,11,3,0,0,0),sends=0,checks=0;
  const provider={async send(){sends++;},async check(_p,code){checks++;return code==='123456';}};
  const repo=new D1SmsLoginMapper(db.binding),env={...settings,...overrides};
  const service=new SmsLoginService(repo,provider,env,()=>time);
  return {db,repo,provider,env,service,get sends(){return sends;},get checks(){return checks;},advance(ms){time+=ms;}};
}
test('phone login creates one ordinary account, stores no raw phone or code, and rejects replay and disabled accounts',async t=>{
  const s=setup(t);
  const {challenge}=await s.service.send(phone,true,'ip');
  await assert.rejects(s.service.login('13900139000','123456',challenge,true,'ip'),/验证码/);
  const user=await s.service.login(phone,'123456',challenge,true,'ip');
  assert.equal(user.role,'USER');assert.equal(user.email,null);assert.equal(user.password,undefined);
  assert.ok(!user.username.includes(phone));assert.equal(user.nickname,'Lyraora8000');
  await assert.rejects(s.service.login(phone,'123456',challenge,true,'ip'),/验证码/);
  s.advance(61000);
  const next=await s.service.send(phone,true,'ip');
  assert.equal((await s.service.login(phone,'123456',next.challenge,true,'ip')).id,user.id);
  assert.equal(s.db.sqlite.prepare('SELECT COUNT(*) n FROM sys_user').get().n,1);
  const stored=s.db.sqlite.prepare('SELECT * FROM sys_user').get();
  assert.equal(stored.phone_hash.length,64);assert.equal(stored.password,null);
  assert.ok(!JSON.stringify(stored).includes(phone));
  s.db.sqlite.prepare('UPDATE sys_user SET status=0 WHERE id=?').run(user.id);
  s.advance(61000);const disabled=await s.service.send(phone,true,'ip');
  await assert.rejects(s.service.login(phone,'123456',disabled.challenge,true,'ip'),e=>e.status===403);
});
test('simultaneous send and verification are claimed once; five wrong attempts exhaust a challenge',async t=>{
  const s=setup(t);
  const sent=await Promise.allSettled([s.service.send(phone,true,'ip'),s.service.send(phone,true,'ip')]);
  assert.equal(sent.filter(x=>x.status==='fulfilled').length,1);assert.equal(s.sends,1);
  const challenge=sent.find(x=>x.status==='fulfilled').value.challenge;
  let complete;
  s.provider.check=()=>new Promise(resolve=>{complete=resolve;});
  const first=s.service.login(phone,'123456',challenge,true,'ip');
  while(!complete) await new Promise(resolve=>setImmediate(resolve));
  await assert.rejects(s.service.login(phone,'123456',challenge,true,'ip'),/验证码/);
  complete(true);await first;
  s.advance(61000);const next=await s.service.send(phone,true,'ip');s.provider.check=async()=>false;
  for(let i=0;i<5;i++)await assert.rejects(s.service.login(phone,'000000',next.challenge,true,'ip'),/验证码/);
  s.provider.check=async()=>{throw Error('must not call provider');};
  await assert.rejects(s.service.login(phone,'123456',next.challenge,true,'ip'),/验证码/);
});
test('consent, configuration, daily spend, hourly phone quota and expiry fail closed',async t=>{
  const s=setup(t,{ALIYUN_PNVS_DAILY_LIMIT:'1'});
  await assert.rejects(s.service.send(phone,false,'ip'),/协议/);
  await assert.rejects(s.service.send('123',true,'ip'),/手机号/);assert.equal(s.sends,0);
  const sent=await s.service.send(phone,true,'ip');s.advance(301000);
  await assert.rejects(s.service.login(phone,'123456',sent.challenge,true,'ip'),/验证码/);
  await assert.rejects(s.service.send('13900139000',true,'ip'),e=>e.status===429);assert.equal(s.sends,1);
  const off=setup(t,{ALIYUN_PNVS_PRIVACY_URL:'http://example.test'});
  assert.equal(off.service.config().enabled,false);
  await assert.rejects(off.service.send(phone,true,'ip'),e=>e.status===503);
  const limited=setup(t);
  for(let i=0;i<5;i++){await limited.service.send(phone,true,'ip');limited.advance(61000);}
  await assert.rejects(limited.service.send(phone,true,'ip'),e=>e.status===429);
});
test('provider failures consume send budgets and check attempts without leaving permanent checking locks',async t=>{
  const s=setup(t);
  s.provider.send=async()=>{throw new SmsLoginError(503,'unavailable');};
  await assert.rejects(s.service.send(phone,true,'ip'),/unavailable/);
  assert.equal(s.db.sqlite.prepare('SELECT count(*) n FROM auth_sms_challenge').get().n,0);
  await assert.rejects(s.service.send(phone,true,'ip'),e=>e.status===429);
  s.advance(61000);s.provider.send=async()=>{};
  const sent=await s.service.send(phone,true,'ip');
  s.provider.check=async()=>{throw new SmsLoginError(503,'unavailable');};
  await assert.rejects(s.service.login(phone,'123456',sent.challenge,true,'ip'),/unavailable/);
  assert.equal(s.db.sqlite.prepare('SELECT state FROM auth_sms_challenge').get().state,'sent');
  s.provider.check=async()=>true;
  assert.ok(await s.service.login(phone,'123456',sent.challenge,true,'ip'));
});
test('Aliyun RPC signing, server-owned template, provider verdicts and sanitized failures',async()=>{
  const calls=[];
  const transport=async(url,options)=>{calls.push({url,options});return Response.json({Code:'OK',Success:true,Model:{VerifyResult:'PASS'}});};
  const provider=new AliyunSmsProvider(settings,transport,()=>Date.UTC(2026,11,3));
  await provider.send(phone,'challenge');assert.equal(await provider.check(phone,'123456','challenge'),true);
  const body=new URLSearchParams(calls[0].options.body),signature=body.get('Signature');body.delete('Signature');
  const encode=s=>encodeURIComponent(s).replace(/[!'()*]/g,c=>`%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const canonical=[...body.keys()].sort().map(k=>`${encode(k)}=${encode(body.get(k))}`).join('&');
  assert.equal(signature,createHmac('sha1',settings.ALIYUN_PNVS_ACCESS_KEY_SECRET+'&').update('POST&%2F&'+encode(canonical)).digest('base64'));
  assert.equal(body.get('TemplateCode'),'100001');assert.equal(body.get('ReturnVerifyCode'),'false');assert.equal(body.get('AutoRetry'),'0');
  assert.equal(calls[0].url,'https://dypnsapi.aliyuncs.com/');assert.equal(calls[0].options.redirect,'manual');
  const unavailable=new AliyunSmsProvider(settings,async()=>{throw Error('secret phone token');});
  await assert.rejects(unavailable.send(phone,'challenge'),e=>e.status===503&&!e.message.includes('secret'));
  const rejected=new AliyunSmsProvider(settings,async()=>Response.json({Code:'OK',Success:true,Model:{VerifyResult:'FAIL'}}));
  assert.equal(await rejected.check(phone,'000000','challenge'),false);
});
test('HTTP controller returns no-store, proper status, existing token contract and no credentials',async t=>{
  const s=setup(t);let grants=0;
  const call=(path,input)=>handleSmsLoginRequest(new Request('https://test/api/auth/sms/'+path,{
    ...(input?{method:'POST',body:JSON.stringify(input)}:{}),headers:{'x-dinqor-client-ip':'ip'}
  }),s.service,async user=>Response.json({code:200,data:{userInfo:{username:user.username}}}),async()=>{grants++;});
  let response=await call('config');assert.equal(response.headers.get('cache-control'),'no-store');
  assert.ok(!(await response.text()).includes('access-key'));
  assert.equal((await call('send',{phone,consent:false})).status,400);
  const sent=await (await call('send',{phone,consent:true})).json();
  response=await call('login',{phone,code:'123456',challenge:sent.data.challenge,consent:true});
  assert.equal(response.status,200);assert.equal(grants,1);assert.ok(!(await response.text()).includes(phone));
  response=await call('send',{phone,consent:true});assert.equal(response.status,429);assert.equal(response.headers.get('retry-after'),'60');
});
test('Core routes SMS through its existing JWT session issuer and disabled-by-default readiness',async t=>{
  const s=setup(t);const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original;});
  globalThis.fetch=async url=>{assert.equal(url,'https://dypnsapi.aliyuncs.com/');return Response.json({Code:'OK',Success:true,Model:{VerifyResult:'PASS'}});};
  const env={...s.env,DB:s.db.binding,INTERNAL_SERVICE_TOKEN:'internal',BILLING_ENABLED:'false'};
  const call=(path,input,custom=env)=>core.fetch(new Request('https://core.test/api/auth/sms/'+path,{
    headers:{'x-dinqor-service-token':'internal','x-dinqor-client-ip':'ip'},...(input?{method:'POST',body:JSON.stringify(input)}:{})
  }),custom,{waitUntil(){}});
  assert.equal((await (await call('config',null,{...env,ALIYUN_PNVS_ENABLED:undefined})).json()).data.enabled,false);
  const sent=await (await call('send',{phone,consent:true})).json();
  const response=await call('login',{phone,code:'123456',challenge:sent.data.challenge,consent:true});
  assert.equal(response.status,200);const result=await response.json();
  const claims=await verifyAccessToken(result.data.accessToken,env.JWT_SECRET);
  assert.equal(claims.role,'USER');assert.ok(result.data.refreshToken);assert.equal(result.data.userInfo.email,null);
  assert.ok(!JSON.stringify(result).includes(phone));
});

test('private SMS verifies once, permits only enabled existing admins and makes no registration changes',async t=>{
  const {handleAdminAuth}=await import('../.test-build/index.js');
  const admin=workerWithAdminSettings({fetch:handleAdminAuth},'core');
  const s=setup(t),old=globalThis.fetch;
  t.after(()=>{globalThis.fetch=old;});
  globalThis.fetch=async url=>{
    assert.equal(url,'https://dypnsapi.aliyuncs.com/');
    return Response.json({Code:'OK',Success:true,Model:{VerifyResult:'PASS'}});
  };
  const env={...s.env,DB:s.db.binding,INTERNAL_SERVICE_TOKEN:'internal'};
  const call=(path,input)=>admin.fetch(new Request('https://core.test/api/auth/sms/'+path,{
    method:'POST',body:JSON.stringify(input),headers:{'x-dinqor-client-ip':'ip'}
  }),env);
  const count=()=>s.db.sqlite.prepare('SELECT count(*) n FROM sys_user').get().n;
  for(const [idx,role,active] of [[0,null,1],[1,'USER',1],[2,'ADMIN',0],[3,'ADMIN',1]]){
    const address=phone.slice(0,-1)+idx;
    const send=await call('send',{phone:address,consent:true});
    assert.equal(send.status,200);
    const {data:{challenge}}=await send.json();
    if(role){
      const hash=s.db.sqlite.prepare('SELECT phone_hash FROM auth_sms_challenge WHERE id=?').get(challenge).phone_hash;
      s.db.sqlite.prepare('INSERT INTO sys_user(username,phone_hash,role,status,registration_grant_pending) VALUES(?,?,?,?,1)')
        .run('fixture'+idx,hash,role,active);
    }
    const before=count();
    const payload={phone:address,code:'123456',consent:true,challenge,adminOnly:false};
    const response=await call('login',payload);
    assert.equal(response.status,role==='ADMIN' && active?200:403);
    const result=await response.json();
    if(response.ok) assert.equal((await verifyAccessToken(result.data.accessToken,env.JWT_SECRET)).role,'ADMIN');
    else assert.equal(result.data,null);
    assert.equal(count(),before);
    assert.equal((await call('login',payload)).status,400);
  }
  assert.equal(s.db.sqlite.prepare('SELECT COUNT(*) n FROM sys_user WHERE phone_masked IS NOT NULL OR registration_grant_pending<>1').get().n,0);
  assert.equal(s.db.sqlite.prepare('SELECT COUNT(*) n FROM points_ledger').get().n,0);
});
