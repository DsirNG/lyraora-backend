import test from 'node:test';
import assert from 'node:assert/strict';
import { PresentationAssetMapper } from '../.test-build/mappers/presentation-asset-mapper.js';
import { HttpPresentationRendererMapper } from '../.test-build/mappers/http-presentation-renderer-mapper.js';
import { AgentPresentationTaskService } from '../.test-build/services/agent-presentation-task-service.js';
import { PresentationError } from '../.test-build/services/agent-presentation-validation.js';
const element=(extra)=>({type:'image',x:0,y:0,width:400,height:400,...extra});
const deck={title:'Images',slides:[{title:'A',layout:'canvas',elements:[element({assetId:7}),element({attachmentId:7}),element({assetId:7})],bullets:[],notes:'',sources:[]}]};

test('PPT resolves both image namespaces by ownership and deduplicates downloads',async()=>{
  const seen=[];
  const mapper=new PresentationAssetMapper({async resolveOwned(user,ids){assert.equal(user,42);assert.deepEqual(ids,[7]);return [{id:7,url:'https://storage.test/uploaded.png',contentType:'image/png'}];}},
    {async findOwned(user,id){assert.equal(user,42);assert.equal(id,7);return {id:7,url:'https://storage.test/generated.jpg',contentType:'image/jpeg'};}},async request=>{
      seen.push(request.url);assert.equal(request.redirect,'manual');return new Response(new Uint8Array([1,2,3]));
    });
  const assets=await mapper.load(42,deck);
  assert.deepEqual(assets.map(v=>v.key),['media:7','attachment:7']);
  assert.deepEqual(seen,['https://storage.test/generated.jpg','https://storage.test/uploaded.png']);
  assert.equal(assets[0].data,'AQID');
});

test('foreign, unavailable and oversized PPT assets cannot reach rendering',async()=>{
  let downloads=0;
  const missing=new PresentationAssetMapper({async resolveOwned(){assert.fail();}},{async findOwned(){return null;}},async()=>{downloads++;});
  await assert.rejects(missing.load(42,deck),/PPT_IMAGE_NOT_FOUND/);assert.equal(downloads,0);
  for (const response of [new Response('x',{status:403}),new Response(new Uint8Array(8*1024*1024+1))]) {
    const mapper=new PresentationAssetMapper({}, {async findOwned(){return {url:'https://storage.test/file.png',contentType:'image/png'};}},async()=>response);
    await assert.rejects(mapper.load(42,{...deck,slides:[{...deck.slides[0],elements:[element({assetId:7})]}]}));
  }
});

test('task waits for assets before renderer and never publishes files on asset failure',async()=>{
  const data=new Map();let renders=0;
  const storage={async get(k){return data.get(k);},async put(k,v){data.set(k,v);},async setAlarm(){},async deleteAlarm(){}};
  const assets={async load(user,value){assert.equal(user,42);assert.equal(value.slides[0].elements[0].assetId,7);throw new PresentationError(502,'PPT_IMAGE_UNAVAILABLE: media:7');}};
  const service=new AgentPresentationTaskService(storage,{async render(){renders++;}}, {async resolveOwned(){assert.fail();}},undefined,assets);
  await service.start({id:'a'.repeat(32),userId:42,conversationId:1,deck});await service.alarm();
  const view=await service.view(42);
  assert.equal(view.status,'failed');assert.equal(view.files,undefined);assert.equal(renders,0);assert.match(view.error,/PPT_IMAGE_UNAVAILABLE/);
});

test('unexpected material errors expose a recoverable stage, never vendor details',async()=>{
 const data=new Map(),storage={async get(k){return data.get(k);},async put(k,v){data.set(k,v);},async setAlarm(){},async deleteAlarm(){}};
 const service=new AgentPresentationTaskService(storage,{async render(){assert.fail();}}, {},undefined,{async load(){throw new Error('private signed storage credential');}});
 await service.start({id:'b'.repeat(32),userId:42,conversationId:1,deck});await service.alarm();
 const view=await service.view(42);assert.equal(view.status,'failed');assert.equal(view.error,'PPT_ASSET_LOAD_FAILED: 图片读取失败，请重试或替换图片');assert.equal(view.files,undefined);
});

const MiB = 1024 * 1024;
const photoDeck = count => ({ slides: [{ elements: Array.from({length:count}, (_, i) => element({assetId:i+1})) }] });
const compactPhoto = {width:1920, height:1080, contentType:'image/jpeg', data:'/9j/AA=='};
const storageRef = id => ({id, url:'https://storage.test/photo-' + id + '?signature=private-fixture', contentType:'image/png'});

test('large owned images are compacted once per namespace without forwarding signed URLs or credentials', async () => {
  const requests = [], downloads = [], lookups = [];
  const renderer = new HttpPresentationRendererMapper('https://renderer.test/base', 'fixture-token', async request => {
    requests.push({url:request.url, method:request.method, auth:request.headers.get('authorization'),
      redirect:request.redirect, body:await request.json()});
    return Response.json({...compactPhoto, key:'media:999'});
  });
  const original = Buffer.alloc(MiB / 2, 42);
  const mapper = new PresentationAssetMapper({
    async resolveOwned(user, ids) {
      lookups.push([user,ids]);
      return [{...storageRef(ids[0]), size:7*MiB}];
    }
  }, {
    async findOwned(user, id) {
      lookups.push([user,id]);
      return {...storageRef(id), size:7*MiB};
    }
  }, async request => {
    downloads.push(request.url);
    assert.equal(request.headers.has('authorization'), false);
    assert.equal(request.redirect, 'manual');
    return new Response(original);
  }, asset => renderer.compact(asset));
  const input = structuredClone(deck);
  input.slides[0].elements[0].url = 'https://untrusted.test/model-provided.png';
  const assets = await mapper.load(42, input);
  assert.deepEqual(lookups, [[42,7],[42,[7]]]);
  assert.deepEqual(downloads, [storageRef(7).url,storageRef(7).url]);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.deepEqual(request, {url:'https://renderer.test/v1/normalize-image', method:'POST', auth:'Bearer fixture-token',
      redirect:'manual', body:{contentType:'image/png', data:original.toString('base64'), compact:true}});
  }
  assert.deepEqual(assets, ['media:7','attachment:7'].map(key => ({key, contentType:'image/jpeg', data:compactPhoto.data})));
});

test('small decks bypass compression, missing size hints use a conservative estimate and tiny images stay intact', async () => {
  const compacted = [];
  const mapper = new PresentationAssetMapper({}, {async findOwned(user,id) {return storageRef(id);}},
    async request => new Response(Buffer.alloc(request.url === storageRef(1).url ? MiB / 2 : 12)),
    async asset => {compacted.push(asset.key); return {...asset, data:'AQID'};});
  const single = await mapper.load(42, photoDeck(1));
  assert.deepEqual(compacted, []);
  assert.equal(Buffer.from(single[0].data,'base64').length, MiB / 2);
  const assets = await mapper.load(42, photoDeck(7));
  assert.deepEqual(compacted, ['media:1']);
  assert.equal(assets[0].data, 'AQID');
  assert.equal(Buffer.from(assets[1].data,'base64').length, 12);
});

test('actual streamed bytes override understated sizes and compressed assets still respect both byte limits', async () => {
  const compacted = [];
  const sizes = [6*MiB, 6*MiB, 8*MiB, 1];
  const mapper = new PresentationAssetMapper({}, {async findOwned(user,id) {return {...storageRef(id), size:1};}},
    async () => new Response(Buffer.alloc(sizes.shift()), {headers:{'content-length':'1'}}),
    async asset => {compacted.push(asset.key); return {...asset, data:asset.data + 'AAAA'};});
  await assert.rejects(mapper.load(42, photoDeck(4)), {status:413});
  assert.deepEqual(compacted, ['media:3']);
  assert.equal(sizes.length, 0);
  const tooLarge = new PresentationAssetMapper({}, {async findOwned() {return storageRef(1);}},
    async () => new Response(new ReadableStream({start(controller) {
      controller.enqueue(new Uint8Array(8*MiB));
      controller.enqueue(new Uint8Array(1));
      controller.close();
    }})), async () => assert.fail('oversized image reached compaction'));
  await assert.rejects(tooLarge.load(42, photoDeck(1)), {status:413});
});

test('ownership, HTTPS, and redirect failures stop image loading before compaction', async () => {
  for (const [second, status] of [[null,404], [{...storageRef(2),url:'http://storage.test/file'},400],
    [{...storageRef(2),url:'https://name:pass@storage.test/file'},400], [storageRef(2),502]]) {
    let downloads = 0;
    const mapper = new PresentationAssetMapper({}, {async findOwned(user,id) {return id === 1 ? storageRef(id) : second;}},
      async request => {
        downloads++;
        assert.equal(request.redirect,'manual');
        return Response.redirect('https://elsewhere.test/file',302);
      }, async () => assert.fail('invalid source reached compaction'));
    await assert.rejects(mapper.load(42, photoDeck(2)), error => {
      assert.equal(error.status,status);
      assert.doesNotMatch(error.message,/signature|private-fixture|name:pass/);
      return true;
    });
    assert.equal(downloads,status === 502 ? 1 : 0);
  }
});

test('compact endpoint requires a configured HTTPS service and valid PNG or JPEG bytes', async () => {
  const input = {key:'attachment:3', contentType:'image/png', data:'iVBORw0KGgo='};
  const rejected = error => {
    assert.equal(error.status, 502);
    assert.equal(error.message, "PPT 素材转换失败");
    assert.doesNotMatch(error.message, /fixture-token|signature|name:pass/);
    return true;
  };
  for (const [url,token] of [['http://renderer.test','fixture-token'],['https://name:pass@renderer.test','fixture-token'],
    ['https://renderer.test','']]) {
    let calls = 0;
    const mapper = new HttpPresentationRendererMapper(url, token, async () => {calls++;});
    await assert.rejects(mapper.compact(input), rejected);
    assert.equal(calls, 0);
  }
  const withResponse = response => new HttpPresentationRendererMapper('https://renderer.test', 'fixture-token', async () => response);
  assert.deepEqual(await withResponse(Response.json({...input, width:1, height:1})).compact(input), input);
  await assert.rejects(withResponse(Response.redirect('https://elsewhere.test/?signature=private-fixture',302)).compact(input), rejected);
  for (const change of [{width:0}, {height:1921}, {width:1.2}, {contentType:'image/gif'}, {data:input.data},
    {contentType:'image/png'}, {data:'AA=='}, {data:'!!!!'}]) {
    await assert.rejects(withResponse(Response.json({...compactPhoto,...change})).compact(input), rejected);
  }
});
