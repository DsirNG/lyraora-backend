import assert from "node:assert/strict";
import test, { afterEach, mock } from "node:test";
import { handleAdminCodeSandboxRequest } from "../.test-build/controllers/admin-code-sandbox-controller.js";
import { HttpCodeSandboxMapper } from "../.test-build/mappers/http-code-sandbox-mapper.js";
import { AgentAttachmentService } from "../.test-build/services/agent-attachment-service.js";
import { AgentCodeSandboxService } from "../.test-build/services/agent-code-sandbox-service.js";
import { AgentRunService, checkpointAnswer } from "../.test-build/services/agent-run-service.js";

afterEach(() => mock.restoreAll());

const PNG_1X1_B64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]).toString("base64");

function createAttachmentStore() {
  const rows = new Map();
  const blobs = new Map();
  let nextId = 1;
  const service = new AgentAttachmentService({
    async create(input) {
      const row = { ...input, id: nextId++, createdAt: "2026-12-08T00:00:00.000Z" };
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
  return { service, rows, blobs };
}

test("admin code sandbox endpoints verify admin auth, runtime info, and PDF smoke test", async () => {
  const mapper = new HttpCodeSandboxMapper("https://sandbox.example", "secret-token", async (url, init) => {
    assert.equal(init.headers.authorization, "Bearer secret-token");
    if (String(url).endsWith("/v1/sandbox/info")) {
      return new Response(JSON.stringify({
        status: "ok",
        python: "3.12.10",
        isolation: "setpriv-uid",
        packages: ["pymupdf", "pillow", "openpyxl"],
        fonts: { serif: true, sans: true },
      }), { headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      exitCode: 0,
      timedOut: false,
      durationMs: 42,
      mountedInputs: [],
      stdout: "ok\n",
      stderr: "",
      inspectImages: [{ name: "preview.png", contentType: "image/png", size: 67, contentBase64: PNG_1X1_B64 }],
      outputFiles: [{
        name: "sandbox-self-test.pdf",
        contentType: "application/pdf",
        size: 16,
        contentBase64: Buffer.from("%PDF-1.7-ok-test").toString("base64"),
      }],
    }), { headers: { "content-type": "application/json" } });
  });

  const adminAuth = { async currentAdminUserId() { return 1; } };
  const deniedAuth = { async currentAdminUserId() { return new Response(JSON.stringify({ code: 403 }), { status: 403 }); } };

  const denied = await handleAdminCodeSandboxRequest(new Request("https://api.example/api/admin/code-sandbox/info"), mapper, deniedAuth);
  assert.equal(denied.status, 403);

  const infoRes = await handleAdminCodeSandboxRequest(new Request("https://api.example/api/admin/code-sandbox/info"), mapper, adminAuth);
  assert.equal(infoRes.status, 200);
  const infoBody = await infoRes.json();
  assert.equal(infoBody.data.isolation, "setpriv-uid");
  assert.deepEqual(infoBody.data.fonts, { serif: true, sans: true });

  const testRes = await handleAdminCodeSandboxRequest(
    new Request("https://api.example/api/admin/code-sandbox/test", { method: "POST" }),
    mapper,
    adminAuth,
  );
  assert.equal(testRes.status, 200);
  assert.equal(testRes.headers.get("content-type"), "application/pdf");
  const pdfText = new TextDecoder().decode(await testRes.arrayBuffer());
  assert.equal(pdfText, "%PDF-1.7-ok-test");
});

test("sandbox deadline returns a batch repair signal before uploads", async t => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const service = new AgentCodeSandboxService({}, {configured:true, async execute(input, signal) {
    deadline.abort();
    signal.throwIfAborted();
  }});
  const stages = [];
  await assert.rejects(service.execute(42,312,22,"timeout",{code:"pass"},undefined,async stage => stages.push(stage)),
    {code:"SANDBOX_TRANSFER_TIMEOUT",retryable:true});
  assert.deepEqual(stages,["read_inputs","sandbox_request"]);
});

test("Python preserves input order with bounded parallel media reads", async () => {
  let active = 0, peak = 0;
  const media = { async readOwned(user, id) {
    assert.equal(user, 42);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, id === 386 ? 10 : 1));
    active--;
    return { bytes: new Uint8Array([1]), contentType: "image/png" };
  } };
  const sandbox = { configured: true, async execute({ inputs }) {
    assert.deepEqual(inputs.map(x => x.name), ["asset_01_386.png", "asset_02_390.png", "asset_03_391.png"]);
    throw new Error("verified inputs");
  } };
  const service = new AgentCodeSandboxService({}, sandbox, media);
  await assert.rejects(service.execute(42, 312, 21, "test", { code: "pass", assetIds: [386,390,391,386] }), /verified inputs/);
  assert.equal(peak, 2);
});

for (const recover of [false, true]) test(recover ? "one user turn repairs two script failures before verified delivery" : "run_python executes visual inspect -> scanned PDF edit -> multimodal self-check and artifact delivery loop", async () => {
  const { service: attachments } = createAttachmentStore();
  const scannedPdfBytes = new TextEncoder().encode("%PDF-1.4-scanned-contract-2026-10-05");
  const uploadedPdf = await attachments.upload(42, {
    name: "扫描全能王 2026-12-8 13.07.pdf",
    type: "application/pdf",
    size: scannedPdfBytes.byteLength,
    bytes: scannedPdfBytes,
  });
  const circleImg = await attachments.upload(42, {
    name: "标注日期.png",
    type: "image/png",
    size: 4,
    bytes: new Uint8Array([1, 2, 3, 4]),
  });

  const sandboxCalls = [];
  const sandboxPort = {
    configured: true,
    async info() {
      return { status: "ok", python: "3.12", isolation: "setpriv-uid", packages: ["pymupdf"], fonts: { serif: true, sans: true } };
    },
    async execute(input) {
      sandboxCalls.push(input);
      assert.equal(input.inputs.length, 1);
      assert.equal(input.inputs[0].name, "扫描全能王 2026-12-8 13.07.pdf");
      assert.equal(new TextDecoder().decode(input.inputs[0].bytes), "%PDF-1.4-scanned-contract-2026-10-05");
      if (recover && sandboxCalls.length <= 2) {
        return { exitCode: 1, timedOut: false, durationMs: 10, stdout: "",
          stderr: sandboxCalls.length === 1 ? "FileNotFoundError: input" : "ValueError: coordinates",
          inspectImages: [], outputFiles: [] };
      }
      if (sandboxCalls.length === (recover ? 3 : 1)) {
        return {
          exitCode: 0,
          timedOut: false,
          durationMs: 85,
          mountedInputs: ["扫描全能王 2026-12-8 13.07.pdf"],
          stdout: "bbox=(382, 54, 548, 82)\n",
          stderr: "",
          inspectImages: [{
            name: "date_crop.png",
            contentType: "image/png",
            size: 67,
            width: 166,
            height: 28,
            dataUrl: `data:image/png;base64,${PNG_1X1_B64}`,
          }],
          outputFiles: [],
        };
      }
      return {
        exitCode: 0,
        timedOut: false,
        durationMs: 140,
        mountedInputs: ["扫描全能王 2026-12-8 13.07.pdf"],
        stdout: "patched date to 2026年09月30日\n",
        stderr: "",
        inspectImages: [{
          name: "patched_verify.png",
          contentType: "image/png",
          size: 67,
          width: 220,
          height: 60,
          dataUrl: `data:image/png;base64,${PNG_1X1_B64}`,
        }],
        outputFiles: [{
          name: "合同_签订日期2026年9月30日.pdf",
          contentType: "application/pdf",
          size: 29,
          bytes: new TextEncoder().encode("%PDF-1.4-patched-2026-09-30\n"),
        }],
      };
    },
  };

  const sandboxService = new AgentCodeSandboxService(attachments, sandboxPort);
  const events = [];
  const savedSpecial = [];
  const state = { status: "ready", messages: [] };
  const repository = {
    async findOwnedConversation(userId, conversationId) {
      return userId === 42 && conversationId === 275
        ? { id: 275, userId: 42, status: state.status, runVersion: 2 } : null;
    },
    async claimTurn(_userId, _conversationId, content, turnAttachments) {
      state.status = "running";
      state.messages.push({
        id: state.messages.length + 1,
        role: "user",
        content,
        attachmentsJson: JSON.stringify(turnAttachments),
      });
      return 2;
    },
    async recentMessages() { return state.messages; },
    async appendEvent(_cid, _rv, eventType, data) {
      events.push({ eventType, data });
      return events.length;
    },
    async startToolInvocation() { return true; },
    async finishToolInvocation() {},
    async saveSpecialMessage(_uid, _cid, _rv, kind, payload) {
      savedSpecial.push({ kind, payload });
    },
    async finishTurn(_uid, _cid, _rv, finalAnswer) {
      state.status = "ready";
      state.finalAnswer = finalAnswer;
      return { answerEventId: 90, completeEventId: 91 };
    },
    async failTurn(_uid, _cid, _rv, msg) {
      state.status = "failed";
      state.error = msg;
      return 92;
    },
    async isCancellationRequested() { return false; },
    async cancelTurn() { return null; },
    async listEventsAfter() { return []; },
  };

  const runService = new AgentRunService(
    repository,
    {
      async candidates() {
        return {
          managed: true,
          endpoints: [{
            providerId: 1,
            baseUrl: "https://models.example/v1",
            apiKey: "test",
            model: "gpt-test",
            apiStyle: "RESPONSES",
          }],
        };
      },
    },
    { async ensureAvailable() { return true; }, async chargeTokens() {} },
    undefined, undefined, undefined,
    attachments,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    sandboxService,
  );

  const modelRequests = [];
  mock.method(globalThis, "fetch", async (_input, init) => {
    const body = JSON.parse(init.body);
    modelRequests.push(body);
    const offset = recover ? 4 : 0;
    const step = modelRequests.length - offset;
    if (step <= 0) {
      const n = modelRequests.length;
      const args = JSON.stringify({attachmentIds:[uploadedPdf.id], purpose:"inspect", code:`print(${n})`});
      const frames = n % 2 ? [
        {type:"response.output_item.added",output_index:0,item:{type:"function_call",call_id:`repair_${n}`,name:"run_python"}},
        {type:"response.function_call_arguments.done",output_index:0,name:"run_python",arguments:args}
      ] : [{type:"response.output_text.delta",delta:"premature stop"}];
      return new Response([...frames,{type:"response.completed",response:{usage:{input_tokens:40,output_tokens:10}}}]
        .map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""),{headers:{"content-type":"text/event-stream"}});
    }
    if (step === 1) {
      const args = JSON.stringify({
        attachmentIds: [uploadedPdf.id],
        purpose: "裁剪右上角签订日期区域定位坐标",
        code: "import fitz; print('crop')",
      });
      const sse = [
        `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "call_crop_1", name: "run_python" } })}`,
        `data: ${JSON.stringify({ type: "response.function_call_arguments.done", output_index: 0, name: "run_python", arguments: args })}`,
        `data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 100, output_tokens: 40 } } })}`,
        "",
      ].join("\n\n");
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    }
    if (step === 2) {
      const args = JSON.stringify({
        attachmentIds: [uploadedPdf.id],
        purpose: "原位替换签订日期为2026年09月30日并导出PDF",
        artifactTitle: "合同_签订日期2026年9月30日.pdf",
        code: "import fitz; print('patch')",
      });
      const sse = [
        `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "call_patch_2", name: "run_python" } })}`,
        `data: ${JSON.stringify({ type: "response.function_call_arguments.done", output_index: 0, name: "run_python", arguments: args })}`,
        `data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 180, output_tokens: 55 } } })}`,
        "",
      ].join("\n\n");
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    }
    const sse = [
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "已将原扫描合同右上角签定时间改为 2026年09月30日，保留原有排版、印章和签名。" })}`,
      `data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 220, output_tokens: 30 } } })}`,
      "",
    ].join("\n\n");
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  });

  const rv = await runService.claimTurn(42, 275, "这个日期改为9.30，然后给我pdf可以不？", [uploadedPdf, circleImg]);
  const outcome = await runService.executeTurn(42, 275, rv, () => {});
  assert.equal(outcome.ok, true);
  assert.equal(modelRequests.length, recover ? 7 : 3);
  assert.equal(sandboxCalls.length, recover ? 4 : 2);
  if (recover) {
    assert.equal(events.filter(e => e.eventType === "reflection").length, 2);
    assert.doesNotMatch(state.finalAnswer, /premature stop/);
    assert.match(JSON.stringify(modelRequests[2].input), /Execution review/);
    assert.match(JSON.stringify(modelRequests[4].input), /Execution review/);
  }

  // Step 1 request exposes run_python tool and exact attachmentId manifest for both PDF and image.
  assert.ok(modelRequests[0].tools.some((tool) => tool.name === "run_python"));
  const step1UserContent = JSON.stringify(modelRequests[0].input);
  assert.match(step1UserContent, /attachmentId: 1, application\/pdf/);
  assert.match(step1UserContent, /attachmentId: 2, image\/png/);

  // Step 2 request receives the cropped date_crop.png image in multimodal input_image blocks!
  const step2InspectTurn = modelRequests.at(-2).input.at(-1);
  assert.equal(step2InspectTurn.role, "user");
  assert.ok(Array.isArray(step2InspectTurn.content));
  assert.ok(step2InspectTurn.content.some(
    (part) => part.type === "input_image" && part.image_url === `data:image/png;base64,${PNG_1X1_B64}`,
  ));

  // Step 3 request receives patched_verify.png for visual self-verification!
  const step3InspectTurn = modelRequests.at(-1).input.at(-1);
  assert.ok(step3InspectTurn.content.some(
    (part) => part.type === "input_image" && part.image_url === `data:image/png;base64,${PNG_1X1_B64}`,
  ));

  // Artifact card is durably saved and emitted, while D1 tool_result events never store base64 image blobs.
  assert.equal(savedSpecial.filter((s) => s.kind === "artifact").length, 1);
  const artifactEvent = events.find((e) => e.eventType === "artifact");
  assert.ok(artifactEvent);
  assert.equal(artifactEvent.data.files[0].path, "合同_签订日期2026年9月30日.pdf");
  assert.match(artifactEvent.data.files[0].url, /^https:\/\/oss\.example\//);

  const toolResultsJson = JSON.stringify(events.filter((e) => e.eventType === "tool_result"));
  assert.match(toolResultsJson, /"deliveryRequired":true/);
  const stages = events.filter(e => e.eventType === "tool_stage").map(e => e.data);
  const last = stages.filter(s => s.invocationId === stages.at(-1).invocationId);
  assert.deepEqual(last.map(s => s.stage), ["read_inputs", "sandbox_request", "prepare_outputs", "upload_outputs", "assemble_result", "save_delivery", "record_result", "adapter_complete"]);
  assert.ok(last.every(s => s.elapsedMs >= s.previousMs && s.previousMs >= 0));
  assert.doesNotMatch(JSON.stringify(stages), /https?:|import fitz|base64|\.pdf/);
  assert.doesNotMatch(toolResultsJson, new RegExp(PNG_1X1_B64.slice(0, 24)));
  assert.match(state.finalAnswer, /2026年09月30日/);
});

test("streams nine originals without changing bytes or splitting UTF-8 response text", async () => {
  const inputs = Array.from({length: 9}, (_, i) => ({name: `图"${i}.png`, bytes: Buffer.alloc(2121001 + i, i + 1)}));
  const mapper = new HttpCodeSandboxMapper("https://sandbox.example", "test", async (_, init) => {
    assert.ok(init.body instanceof ReadableStream);
    const body = await new Response(init.body).json();
    assert.equal(body.inputs.length, 9);
    body.inputs.forEach((file, i) => {
      assert.equal(file.name, inputs[i].name);
      assert.deepEqual(Buffer.from(file.contentBase64, "base64"), inputs[i].bytes);
    });
    const bytes = new TextEncoder().encode(JSON.stringify({stdout:"完成",stderr:"",exitCode:0,timedOut:false,durationMs:1,outputFiles:[],inspectImages:[],mountedInputs:inputs.map(x=>x.name)}));
    return new Response(new ReadableStream({start(c){for(const byte of bytes)c.enqueue(Uint8Array.of(byte));c.close();}}));
  });
  const result = await mapper.execute({code:"pass", inputs});
  assert.equal(result.stdout, "完成");
  assert.equal(result.mountedInputs.length, 9);
});

import { AgentToolExecutionPipeline } from "../.test-build/services/agent-tool-runtime.js";

for (const mode of ["finish", "idle", "cap", "cancel"]) {
  test(`renewable Python deadline: ${mode}`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const parent = new AbortController();
    let current, finish;
    const tool = {
      definition: () => ({ name: "run_python", parameters: { type: "object" }, idleTimeoutMs: 120000, timeoutMs: 300000 }),
      execute(ctx) {
        current = ctx;
        return new Promise((resolve, reject) => {
          finish = () => resolve({ ok: true });
          ctx.signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
        });
      },
    };
    const pipeline = new AgentToolExecutionPipeline(new Map([["run_python", tool]]));
    const pending = pipeline.execute({ name: "run_python", arguments: {} }, { signal: parent.signal });
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(100000);
    current.reportProgress();
    t.mock.timers.tick(100000);
    assert.equal(current.signal.aborted, false);
    if (mode === "finish") {
      finish();
      assert.equal((await pending).ok, true);
      current.reportProgress();
      t.mock.timers.tick(500000);
      assert.equal(current.signal.aborted, false);
    } else if (mode === "cancel") {
      parent.abort();
      await assert.rejects(pending, /cancelled/);
    } else {
      if (mode === "cap") current.reportProgress();
      t.mock.timers.tick(mode === "cap" ? 100000 : 20000);
      await assert.rejects(pending, { code: mode === "cap" ? "TOOL_TIMEOUT" : "TOOL_IDLE_TIMEOUT" });
    }
  });
}

test("large Chinese ZIP response decodes across odd boundaries and reports real transfer progress", async () => {
  const expected = Buffer.alloc(19_089_053, 173);
  const payload = Buffer.from(JSON.stringify({exitCode:0,stdout:"总览",stderr:"",outputFiles:[
    {name:"第二集.zip",contentBase64:expected.toString("base64")},
    {name:"总览.jpg",contentBase64:"YWJj"}],inspectImages:[{name:"预览.png",contentType:"image/png",contentBase64:PNG_1X1_B64}]}));
  let offset = 0;
  const mapper = new HttpCodeSandboxMapper("https://sandbox.example", "test", async () => new Response(new ReadableStream({
    pull(c) {
      if (offset >= payload.length) return c.close();
      const end = offset + (offset < 128 || offset > payload.length - 4096 ? 1 : 65533);
      c.enqueue(payload.subarray(offset,end)); offset = end;
    }
  })));
  const stages=[];
  const out = await mapper.execute({code:"pass",progress:async (stage,bytes)=>stages.push([stage,bytes])});
  assert.equal(out.stdout,"总览");
  assert.ok(expected.equals(out.outputFiles[0].bytes));
  assert.equal(Buffer.from(out.outputFiles[1].bytes).toString(),"abc");
  assert.ok(out.inspectImages[0].dataUrl.endsWith(PNG_1X1_B64));
  assert.ok(stages.filter(([s])=>s==="sandbox_download").length >= 5);
});

test("checkpoint never claims delivery for inspection plus failure", () => {
  const events = [{tool:"run_python",result:{ok:true,deliveredFiles:[]}}, {tool:"run_python",result:{ok:false}}];
  assert.match(checkpointAnswer(events,"已完成并保存",false), /未确认有文件交付/);
  assert.doesNotMatch(checkpointAnswer(events,"已完成并保存",false), /已保存|继续|已完成/);
  assert.match(checkpointAnswer(events.slice(0,1),"",true), /not delivered/);
});

test("sandbox storage exhaustion is not a retryable transport error", async () => {
  const mapper = new HttpCodeSandboxMapper("https://sandbox.example", "test", async () => new Response("full", {status:507}));
  await assert.rejects(mapper.execute({code:"pass", inputs:[]}), {code:"SANDBOX_STORAGE_FULL",retryable:false});
});

import { createCodeSandboxTools } from "../.test-build/services/agent-code-sandbox-tool-adapters.js";
test("missing artifact commit cannot emit optimistic delivery or retry an upload", async () => {
  const events=[];
  const file={attachmentId:7,size:21,url:"/file/7"};
  const sandbox={async execute(){return {ok:true,deliveredFiles:[file],artifact:{files:[file]},inspectAttachments:[],inspectedImages:[]};}};
  const tools=createCodeSandboxTools(sandbox,42,7,1,async (name,data)=>events.push({name,data}),async()=>{throw new Error("commit failed");});
  const result=await tools.get("run_python").execute({invocationId:"once",signal:new AbortController().signal},{expectedOutputCount:1});
  assert.equal(result.retryable,false);
  const receipts=events.filter(e=>e.name==="tool_result");
  assert.equal(receipts.length,1);
  assert.equal(receipts[0].data.result.outcomeUnknown,true);
  assert.equal(receipts[0].data.result.ok,false);
});


test("later upload failure preserves earlier files in a partial card without retrying writes", async () => {
  const uploaded=[],events=[],cards=[];
  const service=new AgentCodeSandboxService({async upload(user,file){
    uploaded.push(file.name);
    if(uploaded.length===2) throw Error("storage timeout");
    return {id:10,name:file.name,contentType:file.type,size:file.size,url:"/file/10"};
  }},{configured:true,async execute(){return {exitCode:0,timedOut:false,inspectImages:[],mountedInputs:[],stdout:"",stderr:"",durationMs:1,
    outputFiles:[1,2,3].map(i=>({name:`${i}.png`,contentType:"image/png",bytes:new Uint8Array([1])}))};}});
  const tool=createCodeSandboxTools(service,42,7,1,async(name,data)=>events.push({name,data}),async out=>cards.push(out.artifact)).get("run_python");
  await tool.execute({invocationId:"partial",signal:new AbortController().signal},{code:"pass"});
  assert.deepEqual(uploaded,["1.png","2.png"]);
  assert.deepEqual(cards[0].files.map(f=>f.attachmentId),[10]);
  const r=events.find(e=>e.name==="tool_result").data.result;
  assert.equal(r.partial,true);assert.equal(r.ok,false);assert.equal(r.retryable,false);
  assert.equal(r.resolvedCount,1);assert.equal(r.expectedCount,3);assert.equal(r.failedPosition,2);
});

test('lost transfer reads the same scoped result once and does not resend code or upload twice',async()=>{
  let key,executes=0,reads=0,uploads=0,claims=0;
  const mapper=new HttpCodeSandboxMapper('https://sandbox.example','test',async(_,init)=>{
    const headers=new Headers(init.headers);
    const id=headers.get('x-sandbox-result-key');
    assert.match(id,/^[0-9a-f]{64}$/);
    const body=await new Response(init.body).json();
    if(!headers.has('x-sandbox-result-mode')){
      executes++; key=id; assert.equal(body.code,'print(1)');return new Response('{');
    }
    reads++; assert.deepEqual(body,{});assert.equal(id,key);
    return Response.json({exitCode:0,stdout:'',stderr:'',outputFiles:[{name:'sample.txt',contentType:'text/plain',contentBase64:'YWJj'}]},
      {headers:{'x-sandbox-result-key':key}});
  });
  const service=new AgentCodeSandboxService({async upload(u,file){uploads++;assert.equal(u,42);assert.equal(Buffer.from(file.bytes).toString(),'abc');return {...file,id:9,url:'https://example.test/9'};}},mapper);
  const result=await service.execute(42,7,1,'tool-a',{code:'print(1)'},undefined,undefined,async()=>++claims===1);
  assert.equal(result.deliveredFiles.length,1);
  assert.deepEqual([executes,reads,claims,uploads],[1,1,1,1]);
  await assert.rejects(service.recover(42,7,1,'tool-a',{},new AbortController().signal,async()=>false),e=>e.code==='DELIVERY_UNCONFIRMED');
  assert.deepEqual([executes,reads,uploads],[1,2,1]);
});

test('recovery refuses a response scoped to another invocation',async()=>{
  const mapper=new HttpCodeSandboxMapper('https://sandbox.example','test',async()=>Response.json({},{headers:{'x-sandbox-result-key':'b'.repeat(64)}}));
  await assert.rejects(mapper.readResult('a'.repeat(64)),e=>e.code==='SANDBOX_INVALID_RESPONSE');
});
import { HttpManagedStorageMapper } from '../.test-build/mappers/http-managed-storage-mapper.js';
test('direct transfer: nine owned images, gated ZIP import, cache recovery, no large Worker payloads',async()=>{
  let claimed=false, imports=0, runs=0, reads=0, key;
  const transfer={id:'a'.repeat(64),sha256:'b'.repeat(64),size:17607174};
  const saved={id:'e'.repeat(36),name:'pages.zip',owner:'42',status:'ready',purpose:'agent.attachment',content_type:'application/zip',size:transfer.size,sha256:transfer.sha256,url:'https://test.invalid/file'};
  const storage=new HttpManagedStorageMapper({STORAGE_SERVICE_URL:'https://test.invalid',STORAGE_SERVICE_TOKEN:'test',STORAGE_SERVICE_ENABLED:'true'}, {}, async(url,init)=>{
    if(url.pathname==='/v1/files/'+saved.id) return Response.json({data:saved});
    assert.equal(url.pathname,'/v1/files/sandbox-transfer');
    const body=JSON.parse(init.body);
    assert.equal(body.owner,42);
    assert.ok(init.body.length<1024);
    key??=body.key; assert.equal(body.key,key);
    if(body.operation==='stage'){
      assert.equal(body.mediaKey,`42/2026/12/${body.index+1}.png`);
      return Response.json({data:{transfer:{...transfer,size:2161762},contentType:'image/png'}});
    }
    assert.equal(body.operation,'import');assert.equal(claimed,true);assert.equal(body.index,0);imports++;
    return Response.json({data:saved});
  });
  const attachments=new AgentAttachmentService({async create(row){return {...row,id:123}}},storage);
  const sandbox=new HttpCodeSandboxMapper('https://sandbox.invalid','test',async(url,init)=>{
    assert.equal(init.headers['x-sandbox-transfer-owner'],'42');
    assert.equal(init.headers['x-sandbox-result-key'],key);
    const wire=await new Response(init.body).text();
    assert.ok(wire.length<4096 && !wire.includes('contentBase64'));
    if(init.headers['x-sandbox-result-mode']==='read'){reads++;assert.equal(wire,'{}')}
    else {runs++;assert.equal(JSON.parse(wire).inputs.length,9)}
    return Response.json({exitCode:0,stdout:'',stderr:'',outputFiles:[{name:saved.name,size:transfer.size,transfer}]},{headers:{'x-sandbox-result-key':key}});
  });
  const agent=new AgentCodeSandboxService(attachments,sandbox,{async transferSource(owner,id){return {mediaKey:`${owner}/2026/12/${id}.png`,contentType:'image/png',size:2161762}},async readOwned(){assert.fail('unexpected byte fetch')}},true);
  const args={code:'print(1)',assetIds:[1,2,3,4,5,6,7,8,9]};
  const signal=new AbortController().signal;
  const outcome=await agent.execute(42,313,30,'test',args,signal,undefined,async()=>claimed=true);
  assert.equal(outcome.deliveredFiles[0].attachmentId,123);
  assert.ok(!JSON.stringify(outcome).includes(transfer.sha256));
  await assert.rejects(agent.recover(42,313,30,'test',args,signal,async()=>false),e=>e.code==='DELIVERY_UNCONFIRMED');
  assert.deepEqual([imports,runs,reads],[1,1,1]);
});

test('ZIP import reconciles a lost response with the identical scoped manifest; never retries conflicts or cancellation',async()=>{
  const scope={owner:1,key:'a'.repeat(64),index:0};
  const transfer={id:'d'.repeat(64),sha256:'b'.repeat(64),size:19183316};
  const env={STORAGE_SERVICE_URL:'https://storage.example',STORAGE_SERVICE_TOKEN:'test',STORAGE_SERVICE_ENABLED:'true'};
  for(const mode of ['lost','conflict','cancel']){
    const sent=[]; const ctrl=new AbortController();
    const storage=new HttpManagedStorageMapper(env,{},async(_,init)=>{
      sent.push(init.body);
      if(mode==='conflict') return new Response(null,{status:409});
      if(mode==='cancel') ctrl.abort();
      if(sent.length===1) throw new Error('lost response');
      return Response.json({data:{owner:'1',id:'c'.repeat(36),status:'ready',purpose:'agent.attachment',size:transfer.size,sha256:transfer.sha256,name:'pages.zip',content_type:'application/zip'}});
    });
    const job=storage.importZip(scope,'pages.zip',transfer,ctrl.signal);
    if(mode==='lost') {assert.equal((await job).size,19183316);assert.equal(sent.length,2);assert.equal(sent[0],sent[1]);}
    else {await assert.rejects(job);assert.equal(sent.length,1);}
  }
});

test('throttles rapid sub-second sandbox progress writes while preserving milestones and skipping empty save_delivery', async () => {
  const persisted = [], ephemeral = [];
  const service = new AgentCodeSandboxService({
    async readOwnedBytes(_u, id) {
      return { name: `in-${id}.txt`, bytes: new Uint8Array([id]) };
    },
    async upload(_u, file) {
      return { id: 100 + file.name.charCodeAt(0), name: file.name, contentType: file.type, size: file.size, url: `/f/${file.name}` };
    },
  }, {
    configured: true,
    async execute(input) {
      await input.progress?.('sandbox_upload', 4 * 1024 * 1024);
      await input.progress?.('sandbox_upload', 8 * 1024 * 1024);
      await input.progress?.('sandbox_response', 0);
      await input.progress?.('sandbox_download', 4 * 1024 * 1024);
      await input.progress?.('sandbox_download', 8 * 1024 * 1024);
      const deliver = input.code.includes('deliver');
      return {
        exitCode: 0, timedOut: false, durationMs: 12, mountedInputs: [], stdout: 'ok', stderr: '', inspectImages: [],
        outputFiles: deliver ? [1, 2, 3, 4].map(i => ({ name: `${i}.png`, contentType: 'image/png', bytes: new Uint8Array([i]) })) : [],
      };
    },
  });
  const tool = createCodeSandboxTools(service, 42, 7, 1, async (event, data, options) => {
    if (options?.ephemeral) ephemeral.push({ event, stage: data.stage, metrics: data.metrics });
    else persisted.push({ event, stage: data.stage });
  }, async () => {}).get('run_python');

  // 1) Multi-input + multi-output burst within <1.5s: sub-stages become ephemeral, milestones stay durable
  await tool.execute({ invocationId: 'burst-1', signal: new AbortController().signal }, { code: 'deliver', attachmentIds: [1, 2, 3, 4] });
  assert.deepEqual(
    persisted.filter(e => e.event === 'tool_stage').map(e => e.stage),
    ['read_inputs', 'sandbox_request', 'prepare_outputs', 'upload_outputs', 'assemble_result', 'save_delivery', 'record_result', 'adapter_complete'],
  );
  assert.ok(ephemeral.some(e => e.stage === 'input_progress'));
  assert.ok(ephemeral.some(e => e.stage === 'sandbox_download' && e.metrics.bytes === 8 * 1024 * 1024));
  assert.ok(ephemeral.some(e => e.stage === 'output_progress'));

  // 2) Inspection-only run (0 delivered files): omits redundant save_delivery write
  persisted.length = 0;
  await tool.execute({ invocationId: 'inspect-only', signal: new AbortController().signal }, { code: 'inspect' });
  assert.equal(persisted.some(e => e.stage === 'save_delivery'), false);
});
