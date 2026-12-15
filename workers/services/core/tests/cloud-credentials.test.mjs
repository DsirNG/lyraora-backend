import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpPhoneCredentialMapper } from '../.test-build/mappers/http-phone-credential-mapper.js';
import { handleCloudCredentialImport } from '../.test-build/controllers/cloud-credential-controller.js';
import { CloudCredentialService } from '../.test-build/services/cloud-credential-service.js';
const env={STORAGE_SERVICE_URL:'https://storage.test',STORAGE_SERVICE_TOKEN:'service-token',STORAGE_ADMIN_TOKEN:'admin-token'};
const legacy={ALIYUN_PNVS_ACCESS_KEY_ID:'legacy-id',ALIYUN_PNVS_ACCESS_KEY_SECRET:'legacy-secret'};
const reply=data=>Response.json({code:200,data});
test('phone runtime resolves a fixed binding without exposing keys to public metadata',async()=>{
 let seen;
 const mapper=new HttpPhoneCredentialMapper(env,async(url,init)=>{seen={url:String(url),init};return reply({accessKeyId:'central-id',accessKeySecret:'central-secret'});});
 const resolved=await mapper.resolve(legacy);
 assert.equal(resolved.ALIYUN_PNVS_ACCESS_KEY_ID,'central-id');assert.equal(legacy.ALIYUN_PNVS_ACCESS_KEY_ID,'legacy-id');
 assert.equal(seen.url,'https://storage.test/v1/service-credentials/phone-login');assert.equal(seen.init.headers.authorization,'Bearer service-token');
 assert.equal(seen.init.redirect,'manual');
});
test('an unbound center and an unconfigured center preserve legacy values, but unavailable center fails closed',async()=>{
 assert.equal(await new HttpPhoneCredentialMapper({}).resolve(legacy),legacy);
 assert.equal(await new HttpPhoneCredentialMapper(env,async()=>reply(null)).resolve(legacy),legacy);
 await assert.rejects(new HttpPhoneCredentialMapper(env,async()=>{throw new Error('upstream-secret');}).resolve(legacy),error=>error.status===503 && !error.message.includes('upstream-secret'));
 await assert.rejects(new HttpPhoneCredentialMapper(env,async()=>reply({accessKeyId:'bad'})).resolve(legacy),error=>error.status===503);
 await assert.rejects(new HttpPhoneCredentialMapper(env,async()=>new Response('x'.repeat(9000))).resolve(legacy),error=>error.status===503);
});
test('legacy import uses admin authorization and returns only an identifier',async()=>{
 let seen;
 const mapper=new HttpPhoneCredentialMapper(env,async(_url,init)=>{seen=init;return reply({id:'imported'});});
 assert.deepEqual(await mapper.importLegacy(legacy,7),{id:'imported'});
 assert.equal(seen.headers.authorization,'Bearer admin-token');assert.equal(seen.headers['x-admin-user-id'],'7');
 assert.deepEqual(JSON.parse(seen.body),{accessKeyId:'legacy-id',accessKeySecret:'legacy-secret'});
});
test('import rejects unauthenticated and nonadmin callers before credential access',async()=>{
 for(const status of [401,403]) {
 const response=await handleCloudCredentialImport(new Request('https://core.test/api/admin/cloud-credentials/import-phone',{method:'POST'}),env,async()=>Response.json({code:status},{status}));
 assert.equal(response.status,status);
 }
});
test('admin import delegates through the service and returns uncached metadata only',async()=>{
 let actor;
 const service=new CloudCredentialService({async importLegacy(settings,id){assert.equal(settings,legacy);actor=id;return {id:'phone-imported'};}});
 const response=await handleCloudCredentialImport(new Request('https://core.test/api/admin/cloud-credentials/import-phone',{method:'POST'}),legacy,async()=>7,service);
 assert.equal(actor,7);assert.equal(response.headers.get('cache-control'),'no-store');
 assert.deepEqual(await response.json(),{code:200,message:'success',data:{id:'phone-imported'}});
});
test('default fetch transport preserves globalThis receiver for Workers runtime',async()=>{
 const originalFetch=globalThis.fetch;
 globalThis.fetch=async function(){
  if(this!==globalThis)throw new TypeError('Illegal invocation');
  return reply({accessKeyId:'central-id',accessKeySecret:'central-secret'});
 };
 try{
  const resolved=await new HttpPhoneCredentialMapper(env).resolve(legacy);
  assert.equal(resolved.ALIYUN_PNVS_ACCESS_KEY_ID,'central-id');
 }finally{globalThis.fetch=originalFetch;}
});
