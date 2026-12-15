import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HttpManagedStorageMapper } from '../.test-build/mappers/http-managed-storage-mapper.js';
import { handleAdminStorageRequest } from '../.test-build/controllers/admin-storage-controller.js';
import { handleAgentAttachmentRequest } from '../.test-build/controllers/agent-attachment-controller.js';
import { AgentAttachmentService } from '../.test-build/services/agent-attachment-service.js';
import { DocumentArtifactService } from '../.test-build/services/document-artifact-service.js';

const env = { STORAGE_SERVICE_URL: 'https://storage.test', STORAGE_SERVICE_TOKEN: 'service-token', STORAGE_ADMIN_TOKEN: 'admin-token', STORAGE_SERVICE_ENABLED: 'true' };
const id = 'a12ab456-1234-1234-1234-123456789abc';
const file = { id, owner: '42', name: 'report.pdf', content_type: 'application/pdf', size: 100, status: 'ready', url: 'https://bucket.oss-cn-beijing.aliyuncs.com/file' };
const response = value => Response.json({ code: 200, message: 'success', data: value });

test('managed document passes markdown and metadata only, never downloads PDF bytes', async () => {
  const calls = [];
  const mapper = new HttpManagedStorageMapper(env, {}, async (url, init) => {
    calls.push({ url: String(url), init }); return response(file);
  });
  const repository = { async create(row) { return { ...row, id: 9 }; } };
  const attachments = new AgentAttachmentService(repository, mapper);
  const documents = new DocumentArtifactService(attachments, () => assert.fail('local generation'), { generate() { assert.fail('Worker byte generation'); } });
  const result = await documents.create(42, 'report.md', 'pdf', '# Report');
  assert.equal(result.name, 'report.pdf');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://storage.test/v1/documents');
  assert.equal(JSON.parse(calls[0].init.body).content, '# Report');
  assert.equal(JSON.parse(calls[0].init.body).name, 'report.pdf');
  assert.equal(calls[1].url, 'https://storage.test/v1/files/' + id);
  assert.equal(calls[1].init.headers['x-owner'], '42');
});

test('new upload stores stable ID while legacy reads retain old mapper', async () => {
  const legacy = { signedReadUrl: async key => 'legacy:' + key };
  const mapper = new HttpManagedStorageMapper(env, legacy, async () => response(file));
  assert.equal(await mapper.write('42/random.pdf', new Uint8Array([1]), 'application/pdf'), 'storage:42:' + id);
  assert.equal(await mapper.signedReadUrl('42/old.pdf'), 'legacy:42/old.pdf');
  await assert.rejects(mapper.signedReadUrl('storage:invalid'), /标识/);
});

test('disabled new writes retain managed reads for safe rollback', async () => {
  const mapper = new HttpManagedStorageMapper({ ...env, STORAGE_SERVICE_ENABLED: 'false' }, { async write() { return 'legacy-key'; } }, async () => response(file));
  assert.equal(mapper.generateDocument, undefined);
  assert.equal(await mapper.write('42/new.pdf', new Uint8Array([1]), 'application/pdf'), 'legacy-key');
  assert.equal(await mapper.signedReadUrl('storage:42:' + id), file.url);
});

test('storage result must match owner and ready lifecycle', async () => {
  for (const changed of [{ owner: '43' }, { status: 'pending' }, { size: 30 * 1024 * 1024 }]) {
    const mapper = new HttpManagedStorageMapper(env, {}, async () => response({ ...file, ...changed }));
    await assert.rejects(mapper.generateDocument(42, 'report.pdf', 'pdf', '# Report'), /无效/);
  }
});

test('PPT writes use their own rule and reading a file never fetches its OSS URL from Agent', async () => {
  const calls = [];
  const mapper = new HttpManagedStorageMapper(env, {}, async (url, init) => {
    calls.push([String(url), init.headers]);
    return init.method === 'GET' ? new Response(new Uint8Array([7])) : response(file);
  }, 'agent.presentation');
  const key = await mapper.write('42/presentation.pdf', new Uint8Array([7]), 'application/pdf');
  assert.equal(calls[0][1]['x-storage-purpose'], 'agent.presentation');
  assert.deepEqual(await mapper.read(key, 1), new Uint8Array([7]));
  assert.equal(calls[1][0], 'https://storage.test/v1/files/' + id + '/content?maxBytes=1');
  assert.equal(calls[1][1]['x-owner'], '42');
});

test('cancellation is forwarded to domestic generation', async () => {
  const controller = new AbortController();
  const mapper = new HttpManagedStorageMapper(env, {}, async (_url, init) => {
    controller.abort(); init.signal.throwIfAborted();
  });
  await assert.rejects(mapper.generateDocument(42, 'report.pdf', 'pdf', '# Report', controller.signal), error => error.name === 'AbortError');
});

test('admin proxy checks identity before network and allowlists operations', async () => {
  const denied = { async currentAdminUserId() { return Response.json({ code: 403 }, { status: 403 }); } };
  assert.equal((await handleAdminStorageRequest(new Request('https://agent.test/api/admin/storage/spaces'), env, denied)).status, 403);
  assert.equal((await handleAdminStorageRequest(new Request('https://agent.test/api/admin/storage/../../v1/files'), env, denied)), null);
  const admin = { async currentAdminUserId() { return 7; } };
  assert.equal((await handleAdminStorageRequest(new Request('https://agent.test/api/admin/storage/unknown'), env, admin)).status, 404);
});

test('admin proxy preserves query but replaces browser authorization with admin credential', async () => {
  const previous = globalThis.fetch;
  let seen;
  globalThis.fetch = async (url, init) => { seen = { url: String(url), init }; return response({ items: [], total: 0 }); };
  try {
    const result = await handleAdminStorageRequest(new Request('https://agent.test/api/admin/storage/files?prefix=reports%2F&page=2', {
      headers: { authorization: 'Bearer browser-token', 'x-admin-user-id': '999' },
    }), env, { async currentAdminUserId() { return 7; } });
    assert.equal(result.status, 200);
    assert.equal(new URL(seen.url).searchParams.get('prefix'), 'reports/');
    assert.equal(seen.init.headers.authorization, 'Bearer admin-token');
    assert.equal(seen.init.headers['x-admin-user-id'], '7');
  } finally { globalThis.fetch = previous; }
});

test('signed URL failure never deletes an already persisted attachment', async () => {
  let deleted = 0;
  const storage = { async write() { return 'storage:42:' + id; }, async delete() { deleted++; }, async signedReadUrl() { throw Error('unavailable'); } };
  const attachments = new AgentAttachmentService({ async create(row) { return { ...row, id: 4 }; } }, storage);
  await assert.rejects(attachments.upload(42, { name: 'file.pdf', type: 'application/pdf', size: 1, bytes: new Uint8Array([1]) }));
  assert.equal(deleted, 0);
});

 test('cloud credential admin proxy never allowlists secret resolution and propagates verified administrator',async()=>{
 const previous=globalThis.fetch;let seen;
 globalThis.fetch=async(url,init)=>{seen={url:String(url),init};return response({records:[],phoneBinding:{credential_id:'',revision:0}});};
 const admin={async currentAdminUserId(){return 7;}};
 try {
   const list=await handleAdminStorageRequest(new Request('https://agent.test/api/admin/cloud-credentials',{headers:{'x-admin-user-id':'999'}}),env,admin);
   assert.equal(list.status,200);assert.equal(seen.url,'https://storage.test/v1/admin/cloud-credentials');assert.equal(seen.init.headers['x-admin-user-id'],'7');
   assert.equal((await handleAdminStorageRequest(new Request('https://agent.test/api/admin/cloud-credentials/phone-login'),env,admin)).status,404);
   const save=await handleAdminStorageRequest(new Request('https://agent.test/api/admin/cloud-credentials/phone-binding',{method:'PUT',body:JSON.stringify({credential_id:'ram',revision:0})}),env,admin);
   assert.equal(save.status,200);assert.equal(seen.url,'https://storage.test/v1/admin/cloud-credentials/phone-binding');
 }finally{globalThis.fetch=previous;}
 });

test('managed attachment content endpoint streams bytes directly without buffering the whole file', async () => {
  const calls = [];
  const mapper = new HttpManagedStorageMapper(env, {}, async (url, init) => {
    calls.push({ url: String(url), headers: init.headers });
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([80, 75]));
        controller.enqueue(new Uint8Array([3, 4]));
        controller.close();
      },
    });
    return new Response(stream, { status: 200 });
  });
  const repository = {
    async findOwned(userId, attachmentId) {
      if (userId !== 42 || attachmentId !== 244) return null;
      return {
        id: 244,
        userId: 42,
        objectKey: 'storage:42:' + id,
        name: 'sample.zip',
        contentType: 'application/zip',
        size: 4,
        mediaAssetId: null,
        createdAt: '2026-12-15T08:13:58.915Z',
      };
    },
  };
  const service = new AgentAttachmentService(repository, mapper);
  const res = await handleAgentAttachmentRequest(
    new Request('https://agent.test/api/agent/conversations/attachments/244/content', { method: 'GET' }),
    service,
    async () => 42,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  assert.equal(res.headers.get('content-length'), '4');
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), new Uint8Array([80, 75, 3, 4]));
  assert.equal(calls[0].url, 'https://storage.test/v1/files/' + id + '/content?maxBytes=4');
  assert.equal(calls[0].headers['x-owner'], '42');
});
