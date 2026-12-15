import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DocumentArtifactService, DocumentArtifactError } from '../.test-build/services/document-artifact-service.js';
import { HttpDocumentConverterMapper } from '../.test-build/mappers/http-document-converter-mapper.js';
import { createDocumentTools } from '../.test-build/services/agent-artifact-tool-adapters.js';
import { handleAdminDocumentServiceRequest } from '../.test-build/controllers/admin-document-service-controller.js';
import { AgentAttachmentError } from '../.test-build/services/agent-attachment-service.js';

test('generation and storage failures retain a safe stage and status', async () => {
  for (const stage of ['generate', 'upload']) {
    const failure = new AgentAttachmentError('private upstream URL and credential', 503);
    let uploads = 0;
    const service = new DocumentArtifactService({ async upload() { uploads++; throw failure; } }, undefined, {
      async generate() { if (stage === 'generate') throw failure; return new TextEncoder().encode('%PDF-test'); },
    });
    await assert.rejects(service.create(42, 'report.pdf', 'pdf', '# Report'), error =>
      error instanceof DocumentArtifactError && error.stage === stage && error.status === 503
      && error.retryable && !error.message.includes('private'));
    assert.equal(uploads, stage === 'generate' ? 0 : 1);
  }
});

test('cancelled generation never starts an attachment upload', async () => {
  const controller = new AbortController();
  const reason = new DOMException('cancelled', 'AbortError');
  const service = new DocumentArtifactService({ async upload() { assert.fail('must not upload'); } }, undefined, {
    async generate(_content, _format, _title, signal) {
      assert.equal(signal, controller.signal);
      controller.abort(reason);
      return new TextEncoder().encode('%PDF-test');
    },
  });
  await assert.rejects(service.create(42, 'report.pdf', 'pdf', '# Report', controller.signal), error => error === reason);
});

test('converter requests receive delivery cancellation', async () => {
  const controller = new AbortController();
  let upstreamSignal;
  const mapper = new HttpDocumentConverterMapper('https://converter.test', 'test-token', async (_url, init) => {
    upstreamSignal = init.signal;
    controller.abort();
    init.signal.throwIfAborted();
  });
  await assert.rejects(mapper.generate('# Text', 'pdf', '', controller.signal));
  assert.equal(upstreamSignal.aborted, true);
});

test('remote generation uploads remote bytes and never invokes the local PDF engine', async () => {
  const files = [];
  const bytes = new TextEncoder().encode('%PDF-remote');
  const service = new DocumentArtifactService({ async upload(user, file) { files.push({ user, ...file }); return { id: 5, name: file.name }; } },
    () => { throw Error('local engine must not run'); },
    { async generate(content, format, title) { assert.equal(content, '# Hello'); assert.equal(format, 'pdf'); assert.equal(title, 'hello'); return bytes; } });
  await service.create(42, 'hello.md', 'pdf', '# Hello');
  assert.equal(files[0].name, 'hello.pdf'); assert.equal(files[0].user, 42); assert.deepEqual(files[0].bytes, bytes);
});

test('document tools deliver generated and converted attachment cards with caller identity', async () => {
  const calls = [];
  const service = {
    async create(user, name, format, content) { calls.push({ user, name, format, content }); return { id: 9, name, contentType: 'application/pdf', url: 'https://files.test/document.pdf', size: 10 }; },
    async convert(user, id, name) { assert.equal(user, 42); assert.equal(id, 8); return { id: 10, name: name + '.pdf', contentType: 'application/pdf', url: 'https://files.test/converted.pdf', size: 20 }; },
  };
  const [generate, convert] = createDocumentTools(service, 42, 7, 2);
  const context = { invocationId: 'call-1' };
  const result = await generate.execute(context, { name: 'report', format: 'pdf', content: '# Hello' });
  assert.equal(calls[0].user, 42); assert.equal(result.data.artifact.files[0].attachmentId, 9);
  const converted = await convert.execute(context, { attachmentId: 8, format: 'pdf', name: 'copy' });
  assert.equal(converted.data.artifact.files[0].attachmentId, 10);
  for (const args of [{ attachmentId: 0, format: 'pdf' }, { attachmentId: 8, format: 'docx' }, { attachmentId: 8, format: 'pdf', name: '../escape' }]) {
    await assert.rejects(convert.execute(context, args));
  }
});

test('conversion preserves original, checks ownership through attachment service and uploads output', async () => {
  let uploads = 0;
  const service = new DocumentArtifactService({
    async previewOwned(user, id) { if (user !== 42) throw Error('not owned'); assert.equal(id, 8); return { bytes: new Uint8Array([1]), name: 'source.pdf', contentType: 'application/pdf' }; },
    async upload(user, file) { uploads++; assert.equal(user, 42); assert.equal(file.name, 'source.pdf'); return { id: 9 }; },
  });
  await assert.rejects(service.convert(99, 8)); assert.equal(uploads, 0);
  assert.equal((await service.convert(42, 8)).id, 9);
});

test('HTTP generation uses private auth and rejects mismatched file types and unsafe origins', async () => {
  const service = new HttpDocumentConverterMapper('https://converter.test', 'test-secret', async (url, init) => {
    assert.equal(url.pathname, '/v1/generate'); assert.equal(init.headers.authorization, 'Bearer test-secret');
    assert.deepEqual(JSON.parse(init.body), { content: '# Text', format: 'docx', title: 'Title' });
    return new Response(new Uint8Array([0x50,0x4b,3,4]), { headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' } });
  });
  assert.equal((await service.generate('# Text', 'docx', 'Title')).length, 4);
  await assert.rejects(new HttpDocumentConverterMapper('http://unsafe.test', 'token').generate('# Text', 'pdf'));
  const invalid = new HttpDocumentConverterMapper('https://converter.test', 'token', async () => new Response('html', { headers: { 'content-type': 'text/html' } }));
  await assert.rejects(invalid.generate('# Text', 'pdf'));
});

test('admin probes reject unauthenticated and non-admin callers before contacting service', async () => {
  for (const status of [401, 403]) {
    const response = await handleAdminDocumentServiceRequest(new Request('https://agent.test/api/admin/document-service/info'),
      { info() { assert.fail('must not probe'); } }, { async currentAdminUserId() { return new Response(null, { status }); } });
    assert.equal(response.status, status);
  }
  const service = { async info() { return { status: 'ok', version: 'LibreOffice test', capabilities: [] }; }, async generate() { return new TextEncoder().encode('%PDF-test'); } };
  const auth = { async currentAdminUserId() { return 42; } };
  const info = await handleAdminDocumentServiceRequest(new Request('https://agent.test/api/admin/document-service/info'), service, auth);
  assert.equal((await info.json()).data.version, 'LibreOffice test');
  const pdf = await handleAdminDocumentServiceRequest(new Request('https://agent.test/api/admin/document-service/test-pdf', { method: 'POST' }), service, auth);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf'); assert.equal(pdf.headers.get('cache-control'), 'private, no-store');
});
