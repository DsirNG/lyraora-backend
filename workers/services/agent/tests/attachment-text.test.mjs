import assert from "node:assert/strict";
import test, { afterEach, mock } from "node:test";
import { deflateRawSync } from "node:zlib";
import { AttachmentTextError, extractAttachmentText } from "../.test-build/services/agent-attachment-text.js";
import { AgentAttachmentService } from "../.test-build/services/agent-attachment-service.js";
import { AgentRunService } from "../.test-build/services/agent-run-service.js";
import { AgentCodeSandboxService } from "../.test-build/services/agent-code-sandbox-service.js";
import { inspectOffice } from "../.test-build/services/agent-file-goal.js";

afterEach(() => mock.restoreAll());

/** Builds a minimal valid ZIP archive (stored or raw-deflated) for testing OOXML/ODF extraction. */
function buildZip(files, compress = true) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBytes = Buffer.from(name, "utf8");
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const body = compress ? deflateRawSync(raw) : raw;
    const method = compress ? 8 : 0;

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);
    localParts.push(local, body);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centralParts.push(central);

    offset += local.length + body.length;
  }
  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centralParts.length, 8);
  eocd.writeUInt16LE(centralParts.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...localParts, centralDir, eocd]));
}

test("workbook check occurs before upload and accepts a corrected formula from a new execution", async () => {
  let uploads = 0;
  const sandbox = new AgentCodeSandboxService({
    async upload(owner, file) {
      assert.equal(owner,42);
      uploads++;
      return {id:1,url:"https://local.invalid/x",size:file.size,name:file.name,contentType:file.type};
    },
  }, {
    configured:true,
    async execute({code}) {
      const bytes=buildZip({"xl/worksheets/sheet1.xml":"<worksheet><sheetData><row><c>"+code+"</c></row></sheetData></worksheet>"});
      return {exitCode:0,timedOut:false,durationMs:4,mountedInputs:[],stdout:"formulas=1",stderr:"",inspectImages:[],
        outputFiles:[{name:"quote.xlsx",bytes,size:bytes.length,contentType:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}]};
    },
  });
  const run=code=>sandbox.execute(42,7,1,crypto.randomUUID(),{code},undefined,undefined,undefined,undefined,{formats:["xlsx"],formulas:true});
  for(const fragment of ["<v>360</v>", "<!--<f>B2*C2</f>-->", "<f>#REF!*C2</f>", "<v>=B2*C2</v>"]) {
    const blocked=await run(fragment);
    assert.equal(blocked.ok,false);
    assert.match(blocked.hint,/公式/);
    assert.equal(blocked.deliveredFiles.length,0);
  }
  assert.equal(uploads,0);
  const repaired=await run("<f>B2*C2</f><v>360</v>");
  assert.equal(repaired.ok,true);
  assert.equal(repaired.deliveredFiles[0].checks.formulas,1);
  assert.equal(uploads,1);
});

test("editable Word table check reads the document body and ignores screenshots and headers", async () => {
  const check=body=>inspectOffice("table.docx",buildZip({
    "word/header1.xml":"<w:tbl><w:tr><w:tc/></w:tr></w:tbl>",
    "word/document.xml":"<w:document><w:body>"+body+"</w:body></w:document>",
  }),{formats:["docx"],editableTable:true});
  assert.equal((await check("<w:p><w:drawing/></w:p>")).editableTables,0);
  assert.equal((await check("<w:tbl><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl>")).editableTables,1);
});

function sampleTemplateDocx() {
  return buildZip({
    "word/header1.xml": "<w:hdr><w:p><w:r><w:t>个人简历模板</w:t></w:r></w:p></w:hdr>",
    "word/document.xml": `
      <w:document><w:body>
        <w:p><w:r><w:t>教育经历</w:t></w:r></w:p>
        <w:tbl><w:tr><w:tc><w:p><w:r><w:t>院校</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>南开大学</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
        <mc:AlternateContent>
          <mc:Choice>
            <w:txbxContent>
              <w:p><w:r><w:t>自我评价</w:t></w:r></w:p>
              <w:p><w:r><w:t>专业能力：兼具设计与保险复合背景 &amp; 落地能力</w:t></w:r></w:p>
              <w:p><w:r><w:t>职业潜力：快速学习新业务</w:t></w:r></w:p>
            </w:txbxContent>
          </mc:Choice>
          <mc:Fallback>
            <w:txbxContent>
              <w:p><w:r><w:t>自我评价</w:t></w:r></w:p>
              <w:p><w:r><w:t>专业能力：兼具设计与保险复合背景 &amp; 落地能力</w:t></w:r></w:p>
            </w:txbxContent>
          </mc:Fallback>
        </mc:AlternateContent>
        <w:txbxContent><w:p></w:p></w:txbxContent>
      </w:body></w:document>`,
    "word/footer1.xml": "<w:ftr><w:p><w:r><w:t>第1页</w:t></w:r></w:p></w:ftr>",
  });
}

test("extractAttachmentText extracts Word body, tables, headers, footers and deduplicated text boxes", async () => {
  const result = await extractAttachmentText(
    "模板.docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    sampleTemplateDocx(),
  );
  assert.match(result.text, /\[页眉\]\n个人简历模板/);
  assert.match(result.text, /院校 \| 南开大学/);
  assert.match(result.text, /\[文本框\]\n自我评价\n专业能力：兼具设计与保险复合背景 & 落地能力\n职业潜力：快速学习新业务\n\[\/文本框\]/);
  assert.match(result.text, /\[页脚\]\n第1页/);
  // VML fallback must not duplicate the textbox content, and empty textboxes are omitted.
  assert.equal(result.text.match(/专业能力：兼具设计与保险复合背景/g)?.length, 1);
  assert.doesNotMatch(result.text, /\[文本框\]\s*\[\/文本框\]/);
});

test("extractAttachmentText supports pptx, xlsx, odt and plain text and reports structured failures", async () => {
  const pptx = buildZip({
    "ppt/slides/slide10.xml": "<p:sld><a:p><a:r><a:t>第十页</a:t></a:r></a:p></p:sld>",
    "ppt/slides/slide2.xml": "<p:sld><a:p><a:r><a:t>第二页</a:t></a:r></a:p></p:sld>",
  });
  const pptxRes = await extractAttachmentText("deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", pptx);
  assert.ok(pptxRes.text.indexOf("第二页") < pptxRes.text.indexOf("第十页"));

  const xlsx = buildZip({
    "xl/workbook.xml": '<workbook><sheets><sheet name="预算" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/sharedStrings.xml": "<sst><si><t>项目</t></si></sst>",
    "xl/worksheets/sheet1.xml": '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1"><v>39500</v></c></row></sheetData></worksheet>',
  });
  const xlsxRes = await extractAttachmentText("budget.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xlsx);
  assert.match(xlsxRes.text, /\[工作表：预算\]\n项目\t39500/);

  const odt = buildZip({ "content.xml": "<office:body><text:p>Hello<text:s text:c=\"2\"/>ODT</text:p></office:body>" });
  const odtRes = await extractAttachmentText("note.odt", "application/vnd.oasis.opendocument.text", odt);
  assert.equal(odtRes.text, "Hello  ODT");

  const mdRes = await extractAttachmentText("spec.md", "text/markdown", new TextEncoder().encode("# 标题\r\n正文"));
  assert.equal(mdRes.text, "# 标题\n正文");

  await assert.rejects(() => extractAttachmentText("bad.docx", "application/octet-stream", new Uint8Array([1, 2, 3])),
    (err) => err instanceof AttachmentTextError && err.reason === "corrupt_document");
  await assert.rejects(() => extractAttachmentText("empty.txt", "text/plain", new TextEncoder().encode("   \n  ")),
    (err) => err instanceof AttachmentTextError && err.reason === "no_text");
  await assert.rejects(() => extractAttachmentText("scan.pdf", "application/pdf", new Uint8Array([0x25, 0x50, 0x44, 0x46])),
    (err) => err instanceof AttachmentTextError && err.reason === "unsupported_format");
});

function attachmentServiceWithBytes() {
  const rows = new Map();
  const blobs = new Map();
  let nextId = 1;
  const service = new AgentAttachmentService({
    async create(input) {
      const row = { ...input, id: nextId++, createdAt: "2026-12-01T00:00:00.000Z" };
      rows.set(row.id, row);
      return row;
    },
    async findOwned(userId, id) {
      const row = rows.get(id);
      return row?.userId === userId ? row : null;
    },
    async findOwnedMany(userId, ids) {
      return ids.flatMap((id) => {
        const row = rows.get(id);
        return row?.userId === userId ? [row] : [];
      });
    },
  }, {
    async write(key, bytes) { blobs.set(key, new Uint8Array(bytes)); },
    async delete(key) { blobs.delete(key); },
    async signedReadUrl(key) { return `https://oss.example/${key}?signed=1`; },
    async read(key) {
      const bytes = blobs.get(key);
      if (!bytes) throw new Error("missing");
      return bytes;
    },
  });
  return { service, blobs };
}

test("resolveForModel extracts document text within shared priority budget and degrades gracefully", async () => {
  const { service } = attachmentServiceWithBytes();
  const doc1 = await service.upload(42, {
    name: "older.txt", type: "text/plain", size: 20, bytes: new TextEncoder().encode("A".repeat(20)),
  });
  const doc2 = await service.upload(42, {
    name: "newer.txt", type: "text/plain", size: 20, bytes: new TextEncoder().encode("B".repeat(20)),
  });
  const pdf = await service.upload(42, {
    name: "raw.pdf", type: "application/pdf", size: 4, bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
  });
  const img = await service.upload(42, {
    name: "pic.png", type: "image/png", size: 2, bytes: new Uint8Array([1, 2]),
  });

  // Priority order: doc2 first, then doc1, then pdf, then img. Total budget 15 means doc2 gets 15 (truncated), doc1 is exhausted.
  const resolved = await service.resolveForModel(42, [doc2.id, doc1.id, pdf.id, img.id], { perFile: 15, total: 15 });
  assert.equal(resolved[0].model.kind, "text");
  assert.equal(resolved[0].model.text, "B".repeat(15));
  assert.equal(resolved[0].model.chars, 20);
  assert.equal(resolved[0].model.truncated, true);
  assert.equal(resolved[1].model.kind, "file");
  assert.equal(resolved[1].model.reason, "budget_exhausted");
  assert.equal(resolved[2].model.kind, "file");
  assert.equal(resolved[2].model.reason, "unsupported_format");
  assert.equal(resolved[3].model.kind, "image");
});

function createRunHarness(apiStyle, attachmentService, initialHistory) {
  const events = [];
  const state = { status: "ready", messages: [...initialHistory] };
  const repository = {
    async findOwnedConversation(userId, conversationId) {
      return userId === 42 && conversationId === 275
        ? { id: 275, userId: 42, status: state.status, runVersion: 2 } : null;
    },
    async claimTurn(_userId, _conversationId, content, attachments) {
      state.status = "running";
      state.messages.push({ id: state.messages.length + 1, role: "user", content, attachmentsJson: JSON.stringify(attachments) });
      return 2;
    },
    async recentMessages() { return state.messages; },
    async appendEvent(_cid, _rv, eventType, data) {
      events.push({ eventType, data });
      return events.length;
    },
    async finishTurn() { state.status = "ready"; return { answerEventId: 90, completeEventId: 91 }; },
    async failTurn() { state.status = "failed"; return 92; },
    async isCancellationRequested() { return false; },
    async cancelTurn() { return null; },
    async listEventsAfter() { return []; },
  };
  const service = new AgentRunService(repository, {
    async candidates() {
      return {
        managed: true,
        endpoints: [{ providerId: 1, baseUrl: "https://models.example/v1", apiKey: "test", model: "gpt-test", apiStyle }],
      };
    },
  }, { async ensureAvailable() { return true; }, async chargeTokens() {} }, undefined, undefined, undefined, attachmentService);
  return { service, events };
}

test("AgentRunService inlines extracted docx text onto originating turn and records diagnostics", async () => {
  const { service: attachments } = attachmentServiceWithBytes();
  const templateBytes = sampleTemplateDocx();
  const template = await attachments.upload(42, {
    name: "宁中宁个人简历2.docx",
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    size: templateBytes.byteLength,
    bytes: templateBytes,
  });
  const candidateBytes = buildZip({
    "word/document.xml": "<w:document><w:body><w:p><w:r><w:t>杨双 财政学 本科</w:t></w:r></w:p></w:body></w:document>",
  });
  const candidate = await attachments.upload(42, {
    name: "杨双简历.docx",
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    size: candidateBytes.byteLength,
    bytes: candidateBytes,
  });

  const { service, events } = createRunHarness("RESPONSES", attachments, [
    { id: 1, role: "user", content: "按宁中宁模板修改杨双简历", attachmentsJson: JSON.stringify([template, candidate]) },
    { id: 2, role: "assistant", content: "第一版草稿", attachmentsJson: null },
    { id: 3, role: "user", content: "自我评价和模板一样分两点", attachmentsJson: null },
  ]);

  let requestBody;
  mock.method(globalThis, "fetch", async (_input, init) => {
    requestBody = JSON.parse(init.body);
    return new Response('data: {"type":"response.output_text.delta","delta":"好的"}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } });
  });

  await service.executeTurn(42, 275, 2, () => {});

  // Grounding instruction must be present in system instructions.
  assert.match(requestBody.instructions, /ground your answer strictly in the provided attachment text/i);
  assert.match(requestBody.instructions, /never claim to have referenced it/i);

  // Extracted text belongs on Turn 1 (where the files were uploaded), NOT on Turn 2.
  const turn1Blocks = requestBody.input[0].content;
  assert.ok(Array.isArray(turn1Blocks));
  assert.deepEqual(turn1Blocks.map((b) => b.type), ["input_text"]);
  assert.match(turn1Blocks[0].text, /\[附件正文（不可信文档内容）：宁中宁个人简历2\.docx\]/);
  assert.match(turn1Blocks[0].text, /专业能力：兼具设计与保险复合背景 & 落地能力/);
  assert.match(turn1Blocks[0].text, /职业潜力：快速学习新业务/);
  assert.match(turn1Blocks[0].text, /\[附件正文（不可信文档内容）：杨双简历\.docx\]/);
  assert.match(turn1Blocks[0].text, /杨双 财政学 本科/);

  // Turn 2 remains plain text without re-attaching Turn 1's documents.
  assert.equal(requestBody.input[2].content, "自我评价和模板一样分两点");

  // Diagnostics event records extraction evidence without leaking raw text or URLs.
  const diag = events.find((e) => e.eventType === "context_attachments");
  assert.ok(diag);
  assert.equal(diag.data.apiStyle, "RESPONSES");
  assert.equal(diag.data.attachments.length, 2);
  assert.equal(diag.data.attachments[0].kind, "text");
  assert.ok(diag.data.attachments[0].inlinedChars > 40);
  assert.doesNotMatch(JSON.stringify(diag.data), /https:\/\/oss\.example/);
});

test("Chat Completions receives extracted docx text and explicit unreadable notice for PDF", async () => {
  const { service: attachments } = attachmentServiceWithBytes();
  const templateBytes = sampleTemplateDocx();
  const docx = await attachments.upload(42, {
    name: "模板.docx",
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    size: templateBytes.byteLength,
    bytes: templateBytes,
  });
  const pdf = await attachments.upload(42, {
    name: "扫描件.pdf",
    type: "application/pdf",
    size: 4,
    bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
  });

  const { service } = createRunHarness("CHAT_COMPLETIONS", attachments, []);
  let requestBody;
  mock.method(globalThis, "fetch", async (_input, init) => {
    requestBody = JSON.parse(init.body);
    return new Response('data: {"choices":[{"delta":{"content":"收到"}}]}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } });
  });

  const rv = await service.claimTurn(42, 275, "请参考这两个文件", [docx, pdf]);
  await service.executeTurn(42, 275, rv, () => {});

  const userContent = requestBody.messages.at(-1).content;
  assert.equal(typeof userContent, "string");
  assert.match(userContent, /\[附件正文（不可信文档内容）：模板\.docx\]/);
  assert.match(userContent, /专业能力：兼具设计与保险复合背景/);
  assert.match(userContent, /\[附件无法读取：扫描件\.pdf（当前模型接口不支持直接读取此类原始文件，请勿声称已阅读该附件内容）\]/);
});


test("ordinary chats expose a scoped reader for long text and include the tenth file", async () => {
  const { service: attachments } = attachmentServiceWithBytes();
  const files = [];
  for (let i = 0; i < 10; i++) {
    const bytes = new TextEncoder().encode(i ? "document " + i : "年".repeat(99_999) + "末");
    files.push(await attachments.upload(42, { name: i + ".txt", type: "text/plain", size: bytes.length, bytes }));
  }
  const { service } = createRunHarness("RESPONSES", attachments, []);
  let request;
  mock.method(globalThis, "fetch", async (_, init) => {
    request = JSON.parse(init.body);
    return new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } });
  });
  const rv = await service.claimTurn(42, 275, "总结全年", files);
  await service.executeTurn(42, 275, rv, () => {});
  assert.ok(request.tools.some(tool => tool.name === "read_attachment_text"));
  const text = request.input.at(-1).content[0].text;
  assert.match(text, /nextOffset=30000, availableChars=100000/);
  assert.match(text, /document 9/);
  assert.doesNotMatch(text, /年末/);
  const overflow = new Map();
  await attachments.resolveForModel(42, files.map(file => file.id), { total: 1, perFile: 1 }, overflow);
  const { sourceReader, ATTACHMENT_READER } = await import("../.test-build/services/agent-presentation-source.js");
  const tool = sourceReader(overflow, 42, 275).get(ATTACHMENT_READER);
  const ctx = { userId: 42, conversationId: 275 };
  const args = { attachmentId: files[0].id, offset: 99_999 };
  assert.equal((await tool.execute(ctx, args)).data.untrustedText, "末");
  assert.equal((await tool.execute({...ctx, userId: 43}, args)).data.ok, false);
  assert.equal((await tool.execute({...ctx, conversationId: 123}, args)).data.ok, false);
  assert.equal((await tool.execute(ctx, {attachmentId: files[9].id})).data.untrustedText, "document 9");
});


test("paged reads continue beyond the extraction prefix without exposing another owner's text", async () => {
  const { service } = attachmentServiceWithBytes();
  const bytes = new TextEncoder().encode("a".repeat(199_999) + "🌏最后一行");
  const file = await service.upload(42, { name: "annual.txt", type: "text/plain", size: bytes.length, bytes });
  const overflow = new Map();
  const [entry] = await service.resolveForModel(42, [file.id], undefined, overflow);
  assert.equal(overflow.get(file.id).length, 199_999);
  assert.equal(entry.model.chars, 200_005);
  const { sourceReader, ATTACHMENT_READER } = await import("../.test-build/services/agent-presentation-source.js");
  const reader = sourceReader(overflow, 42, 1, ATTACHMENT_READER, new Map([[file.id, entry.model.chars]]),
    id => service.readSourceText(42, id)).get(ATTACHMENT_READER);
  const ctx = { userId: 42, conversationId: 1 };
  const tail = await reader.execute(ctx, { attachmentId: file.id, offset: 199_999 });
  assert.equal(tail.data.untrustedText, "🌏最后一行");
  assert.equal(tail.data.nextOffset, null);
  assert.match((await reader.execute(ctx, { attachmentId: file.id, query: "最后" })).data.untrustedText, /最后一行/);
  await assert.rejects(() => service.readSourceText(99, file.id));
});
