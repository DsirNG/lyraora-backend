import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {D1DomainMapper} from '../.test-build/mappers/d1-domain-mapper.js';
import {D1DomainProviderMapper} from '../.test-build/mappers/d1-domain-provider-mapper.js';
import {AesDomainCredentialCipher} from '../.test-build/mappers/domain-credential-cipher.js';
import {DomainProviderService} from '../.test-build/services/domain-provider-service.js';
import {DomainService} from '../.test-build/services/domain-service.js';
import {handleDomainProviderRequest} from '../.test-build/controllers/domain-provider-controller.js';
const input={name:'DigitalPlat',consoleUrl:'https://dashboard.digitalplat.org/',account:'owner@example.test',defaultRecipient:'notify@example.test'};
function setup(t,key=Buffer.alloc(32,7).toString('base64')) {
 const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());sql.exec('PRAGMA foreign_keys=ON');
 for(const file of ['0019_managed_domains.sql','0020_domain_providers.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 const db={prepare(query){let args=[];const stmt={bind(...a){args=a;return stmt;},async first(){return sql.prepare(query).get(...args)??null;},async all(){return {results:sql.prepare(query).all(...args)};},async run(){return {meta:{changes:Number(sql.prepare(query).run(...args).changes)}};}};return stmt;}};
 const repository=new D1DomainProviderMapper(db),cipher=new AesDomainCredentialCipher(key),service=new DomainProviderService(repository,cipher),messages=[];
 const domains=new DomainService(new D1DomainMapper(db),{async send(...args){messages.push(args);return true;}},repository);
 return {sql,repository,cipher,service,domains,messages};
}
test('password is optional, encrypted at rest, absent from list/save responses and revealed only explicitly',async t=>{
 const {sql,repository,service}=setup(t);
 let row=await service.save(undefined,input);
 assert.equal(row.hasPassword,false);
 await assert.rejects(service.reveal(row.id,42),/未保存/);
 row=await service.save(row.id,{...input,revision:1,password:' secret with spaces '});
 assert.equal(row.hasPassword,true);assert.equal('password' in row,false);assert.equal('encryptedPassword' in row,false);
 const stored=await repository.find(row.id);
 assert.ok(stored.encryptedPassword.startsWith('v1.'));assert.ok(!stored.encryptedPassword.includes('secret'));
 assert.equal(JSON.stringify(await service.list()).includes('secret'),false);
 assert.equal((await service.reveal(row.id,42)).password,' secret with spaces ');
 assert.equal(sql.prepare('SELECT actor_id FROM domain_provider_credential_audit').get().actor_id,42);
 await service.save(row.id,{...input,revision:2,password:''});
 assert.equal((await service.reveal(row.id,42)).password,' secret with spaces ');
 await service.save(row.id,{...input,revision:3,clearPassword:true});
 assert.equal((await repository.find(row.id)).encryptedPassword,null);
});
test('cipher binds ciphertext to the provider and rejects tampering or missing encryption keys',async t=>{
 const {cipher,service}=setup(t,undefined);
 const encrypted=await cipher.encrypt('provider-1','test password');
 await assert.rejects(cipher.decrypt('provider-2',encrypted));
 const bad=new AesDomainCredentialCipher('invalid-key');
 await assert.rejects(bad.encrypt('x','test'));
 const invalid=setup(t,'invalid-key');
 await assert.rejects(invalid.service.save(undefined,{...input,password:'secret'}),/加密/);
 assert.equal((await invalid.service.save(undefined,input)).hasPassword,false);
 assert.ok(service);
});
test('selected provider supplies current renewal URL, linked accounts cannot be deleted, mail never includes credentials',async t=>{
 const {service,domains,messages}=setup(t);
 const provider=await service.save(undefined,{...input,password:'sensitive-value'});
 const domain={name:'dinqor.qd.je',providerId:provider.id,expiresOn:'2027-12-02',renewalOn:'2027-08-04',recipient:'notify@example.test',notes:'Free renewal',enabled:true};
 await domains.save(undefined,domain);
 await assert.rejects(service.remove(provider.id,1),/关联/);
 await service.save(provider.id,{...input,consoleUrl:'https://dashboard.digitalplat.org/domains',revision:1});
 assert.equal((await domains.list()).records[0].renewalUrl,'https://dashboard.digitalplat.org/domains');
 await domains.processDue(new Date('2027-08-04T01:00:00Z'));
 assert.match(messages[0][2],/https:\/\/dashboard.digitalplat.org\/domains/);
 assert.ok(!messages[0][2].includes('sensitive-value'));assert.ok(!messages[0][2].includes(input.account));
 await assert.rejects(domains.save(undefined,{...domain,providerId:null}),/选择域名商/);
 await assert.rejects(domains.save(undefined,{...domain,providerId:crypto.randomUUID()}),/不存在/);
});
test('provider validation rejects unsafe URLs and stale revisions, but allows multiple distinct accounts',async t=>{
 const {service}=setup(t);
 for(const change of [{consoleUrl:'javascript:alert(1)'},{consoleUrl:'https://user:secret@example.test/'},{account:''},{defaultRecipient:'invalid'},{password:123}])await assert.rejects(service.save(undefined,{...input,...change}));
 const one=await service.save(undefined,input);
 await assert.rejects(service.save(undefined,input),/重复/);
 await assert.rejects(service.save(one.id,{...input,revision:4}),/已更新/);
 await service.save(undefined,{...input,account:'other@example.test'});
 assert.equal((await service.list()).records.length,2);
});
test('list, writes and password reveal require ADMIN; reveal is POST and no-store',async t=>{
 const {service}=setup(t);const row=await service.save(undefined,{...input,password:'test-value'});
 for(const [headers,status] of [[{},401],[{'x-user-id':'42','x-user-role':'USER'},403]]){
   for(const [method,suffix] of [['GET',''],['POST',''],['PUT','/'+row.id],['DELETE','/'+row.id],['POST','/'+row.id+'/password']]){
     const r=await handleDomainProviderRequest(new Request('https://test/api/admin/domain-providers'+suffix,{method,headers}),service);assert.equal(r.status,status);
   }
 }
 const headers={'x-user-id':'42','x-user-role':'ADMIN'};
 const r=await handleDomainProviderRequest(new Request('https://test/api/admin/domain-providers/'+row.id+'/password',{method:'POST',headers}),service);
 assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'no-store');assert.equal((await r.json()).data.password,'test-value');
 const get=await handleDomainProviderRequest(new Request('https://test/api/admin/domain-providers/'+row.id+'/password',{headers}),service);assert.equal(get.status,405);
});
