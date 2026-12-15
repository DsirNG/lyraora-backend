import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentAttachmentService } from "../.test-build/services/agent-attachment-service.js";
import { HttpDocumentConverterMapper } from "../.test-build/mappers/http-document-converter-mapper.js";
import { handleAgentAttachmentRequest } from "../.test-build/controllers/agent-attachment-controller.js";

test("preview checks ownership before storage/conversion and keeps original download", async () => {
  let reads = 0, conversions = 0;
  const original = new Uint8Array([1, 2, 3]);
  const pdf = new TextEncoder().encode("%PDF-1.7 test");
  const service = new AgentAttachmentService({ async findOwned(user, id) {
    return user === 42 && id === 8 ? { name: "简历.docx", objectKey: "42/resume.docx", size: 3, contentType: "application/octet-stream" } : null;
  } }, { async read(key, size) { reads++; assert.equal(key, "42/resume.docx"); assert.equal(size, 3); return original; } }, undefined,
  { async convert(bytes, extension) { conversions++; assert.deepEqual(bytes, original); assert.equal(extension, "docx"); return pdf; } });
  const request = () => new Request("https://agent.test/api/agent/conversations/attachments/8/preview", { method: "POST" });
  assert.equal((await handleAgentAttachmentRequest(request(), service, async () => new Response(null, { status: 401 }))).status, 401);
  assert.equal((await handleAgentAttachmentRequest(request(), service, async () => 99)).status, 404);
  assert.equal(reads, 0); assert.equal(conversions, 0);
  const response = await handleAgentAttachmentRequest(request(), service, async () => 42);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/pdf");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.match(response.headers.get("content-disposition"), /\.pdf/);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), pdf);
  assert.deepEqual((await service.readOwned(42, 8)).bytes, original);
  assert.equal(conversions, 1);
});

test("invalid metadata and truncated originals never reach converter", async () => {
  for (const [name, size, expected] of [["a.txt", 3, 400], ["a.doc", 21*1024*1024, 413], ["a.docx", 4, 502]]) {
    const service = new AgentAttachmentService({ async findOwned() { return { name, size, objectKey: "42/file" }; } },
      { async read() { return new Uint8Array(3); } }, undefined, { async convert() { assert.fail("must not convert"); } });
    await assert.rejects(service.previewOwned(42, 8), error => error.status === expected);
  }
});

test("converter sends bytes and private service credential only", async () => {
  const converter = new HttpDocumentConverterMapper("https://converter.example", "private-test-token", async (url, init) => {
    assert.equal(String(url), "https://converter.example/v1/convert");
    assert.equal(init.redirect, "manual"); assert.equal(init.method, "POST");
    assert.deepEqual(init.headers, { authorization: "Bearer private-test-token", "content-type": "application/octet-stream", "x-document-format": "docx" });
    assert.deepEqual([...new Uint8Array(init.body)], [1,2]);
    return new Response("%PDF-1.7", { headers: { "content-type": "application/pdf" } });
  });
  assert.equal(new TextDecoder().decode(await converter.convert(new Uint8Array([1,2]), "docx")), "%PDF-1.7");
});

test("converter rejects invalid endpoints, upstream errors, oversized and non-PDF results", async () => {
  for (const endpoint of [undefined, "http://converter.example", "https://converter.example?secret=x"]) {
    await assert.rejects(new HttpDocumentConverterMapper(endpoint, "token", async () => assert.fail()).convert(new Uint8Array(1), "doc"), e => e.status === 503);
  }
  for (const [response, expected] of [
    [new Response(null, { status: 422 }), 422], [new Response(null, { status: 429 }), 429],
    [new Response(null, { status: 302, headers: { location: "https://other.example" } }), 503],
    [new Response("bad", { headers: { "content-type": "application/pdf" } }), 502],
    [new Response("%PDF-1.7", { headers: { "content-type": "application/pdf", "content-length": String(21*1024*1024) } }), 413],
    [new Response(new Uint8Array(20*1024*1024+1), { headers: { "content-type": "application/pdf" } }), 413],
  ]) {
    await assert.rejects(new HttpDocumentConverterMapper("https://converter.example", "token", async () => response).convert(new Uint8Array(1), "doc"), e => e.status === expected);
  }
});

test("converter connection and interrupted response errors remain sanitized", async () => {
  const transports = [
    async () => { throw new Error("private upstream detail"); },
    async () => new Response(new ReadableStream({ start(controller) { controller.error(new Error("private upstream detail")); } }),
      { headers: { "content-type": "application/pdf" } }),
  ];
  for (const transport of transports) {
    await assert.rejects(new HttpDocumentConverterMapper("https://converter.example", "token", transport).convert(new Uint8Array(1), "doc"),
      error => error.status === 503 && !error.message.includes("private upstream"));
  }
});
