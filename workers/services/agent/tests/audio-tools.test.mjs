import assert from "node:assert/strict";
import test, { afterEach, mock } from "node:test";
import { AgentAttachmentService } from "../.test-build/services/agent-attachment-service.js";
import { AgentAudioService } from "../.test-build/services/agent-audio-service.js";
import { OpenAiAgentAudioMapper } from "../.test-build/mappers/openai-agent-audio-mapper.js";
import { HttpDocumentConverterMapper } from "../.test-build/mappers/http-document-converter-mapper.js";
import { AgentRunService } from "../.test-build/services/agent-run-service.js";

afterEach(() => mock.restoreAll());

function createAttachmentSetup() {
  const rows = new Map();
  const blobs = new Map();
  let nextId = 1;
  const service = new AgentAttachmentService({
    async create(input) {
      const row = { ...input, id: nextId++, createdAt: "2026-12-03T00:00:00.000Z" };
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
    async signedReadUrl(key) { return `https://oss.example/${key}`; },
    async read(key) { return blobs.get(key) ?? new Uint8Array(); },
  });
  return { service, rows, blobs };
}

test("AgentAttachmentService resolves audio attachments with kind=audio and enforces ownership on read_audio", async () => {
  const { service: attachments } = createAttachmentSetup();
  const uploaded = await attachments.upload(42, {
    name: "瑶族舞曲.m4a",
    type: "audio/mp4",
    size: 4,
    bytes: new Uint8Array([10, 20, 30, 40]),
  });
  const forModel = await attachments.resolveForModel(42, [uploaded.id]);
  assert.equal(forModel[0].model.kind, "audio");

  let externalCalls = 0;
  const audioService = new AgentAudioService(attachments, {
    async transcribeSpeech() {
      externalCalls++;
      return { text: "测试语音", model: "whisper-1" };
    },
    async understandAudio() {
      externalCalls++;
      return { analysis: "听感描述", model: "gpt-4o-audio-preview" };
    },
  });

  await assert.rejects(
    audioService.readAudio(99, { attachmentId: uploaded.id, mode: "transcribe" }, [
      { providerId: 1, baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "gpt-4.1", apiStyle: "RESPONSES" },
    ]),
    (err) => err.status === 404,
  );
  assert.equal(externalCalls, 0);

  const ok = await audioService.readAudio(42, { attachmentId: uploaded.id, mode: "transcribe" }, [
    { providerId: 1, baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "gpt-4.1", apiStyle: "RESPONSES" },
  ]);
  assert.equal(ok.transcript, "测试语音");
  assert.equal(ok.hasSpeech, true);
});

test("OpenAiAgentAudioMapper falls back to whisper-1 when gpt-4o-mini-transcribe is unsupported and sends base64 input_audio", async () => {
  const hitModels = [];
  const mapper = new OpenAiAgentAudioMapper(async (input, init) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/audio/transcriptions")) {
      const model = init.body.get("model");
      hitModels.push(model);
      if (model === "gpt-4o-mini-transcribe") {
        return new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404 });
      }
      return Response.json({
        text: "会议纪要第一条",
        language: "zh",
        duration: 12.5,
        segments: [{ start: 0, end: 3.2, text: "会议纪要第一条" }],
      });
    }
    if (url.pathname.endsWith("/chat/completions")) {
      const body = JSON.parse(init.body);
      assert.equal(body.messages[1].content[1].type, "input_audio");
      assert.equal(body.messages[1].content[1].input_audio.format, "mp3");
      assert.equal(body.messages[1].content[1].input_audio.data, "AQID");
      return Response.json({
        choices: [{ message: { content: "这是一段欢快的民族管弦乐，小提琴主奏。" } }],
        usage: { prompt_tokens: 120, completion_tokens: 25 },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const endpoint = { providerId: 1, baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "gpt-4.1", apiStyle: "RESPONSES" };
  const speech = await mapper.transcribeSpeech(endpoint, {
    bytes: new Uint8Array([1, 2, 3]),
    name: "meeting.m4a",
    contentType: "audio/mp4",
  });
  assert.deepEqual(hitModels, ["gpt-4o-mini-transcribe", "whisper-1"]);
  assert.equal(speech.model, "whisper-1");
  assert.equal(speech.text, "会议纪要第一条");
  assert.equal(speech.segments.length, 1);

  const understood = await mapper.understandAudio(endpoint, {
    audioBytes: new Uint8Array([1, 2, 3]),
    format: "mp3",
    prompt: "分析配器",
  });
  assert.match(understood.analysis, /小提琴主奏/);
});

test("HttpDocumentConverterMapper posts owner-checked audio bytes to /v1/audio/transcode and /v1/audio/transcribe-music", async () => {
  const requests = [];
  const mapper = new HttpDocumentConverterMapper("https://converter.test", "secret-token", async (url, init) => {
    const parsedUrl = new URL(url);
    requests.push({ pathname: parsedUrl.pathname, headers: init.headers });
    if (parsedUrl.pathname === "/v1/audio/transcode") {
      return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), {
        headers: { "content-type": "audio/mpeg", "x-audio-duration-ms": "4500" },
      });
    }
    return Response.json({
      instrument: "violin",
      analyzedStartSec: 0,
      analyzedDurationSec: 4.5,
      tempoBpm: 96,
      timeSignature: "4/4",
      estimatedKey: "Em",
      keyMode: "minor",
      keyConfidence: 0.84,
      noteCount: 4,
      measureCount: 1,
      pitchRange: { lowestMidi: 64, lowestPitch: "E4", highestMidi: 71, highestPitch: "B4" },
      texture: "solo_or_clear_melody",
      averageNoteConfidence: 0.91,
      percussiveRatio: 0.08,
      chordsByBar: ["Em"],
      notes: [{ startSec: 0, endSec: 0.5, durationSec: 0.5, midi: 64, pitch: "E4", confidence: 0.92 }],
      abcNotation: "X:1\nT:瑶族舞曲\nM:4/4\nL:1/16\nK:Em\nE4 G4 A4 B4 |]",
      musicXml: "<score-partwise version=\"4.0\"></score-partwise>",
    });
  });

  const transcoded = await mapper.transcodeToMp3(new Uint8Array([1, 2, 3]), "m4a");
  assert.equal(transcoded.durationMs, 4500);
  assert.equal(requests[0].headers["x-audio-format"], "m4a");

  const music = await mapper.transcribeMusic(new Uint8Array([1, 2, 3]), {
    format: "m4a",
    instrument: "violin",
    title: "瑶族舞曲",
  });
  assert.equal(music.estimatedKey, "Em");
  assert.equal(decodeURIComponent(requests[1].headers["x-audio-title"]), "瑶族舞曲");
});

test("AgentRunService exposes audio attachment IDs, invokes transcribe_music, and delivers an interactive .abc violin score artifact", async () => {
  const { service: attachments } = createAttachmentSetup();
  const audio = await attachments.upload(42, {
    name: "瑶族舞曲.m4a",
    type: "audio/mp4",
    size: 4,
    bytes: new Uint8Array([1, 2, 3, 4]),
  });

  const audioService = new AgentAudioService(
    attachments,
    {
      async transcribeSpeech() { return { text: "", model: "whisper-1" }; },
      async understandAudio() { return { analysis: "小提琴与管弦乐演奏", model: "gpt-4o-audio-preview" }; },
    },
    {
      async transcodeToMp3() { return { bytes: new Uint8Array([1, 2]), durationMs: 3000 }; },
      async transcribeMusic(_bytes, opts) {
        assert.equal(opts.instrument, "violin");
        return {
          instrument: "violin",
          analyzedStartSec: 0,
          analyzedDurationSec: 12,
          tempoBpm: 92,
          timeSignature: "4/4",
          estimatedKey: "Em",
          keyMode: "minor",
          keyConfidence: 0.88,
          noteCount: 8,
          measureCount: 2,
          pitchRange: { lowestMidi: 64, lowestPitch: "E4", highestMidi: 76, highestPitch: "E5" },
          texture: "accompanied_melody",
          averageNoteConfidence: 0.89,
          percussiveRatio: 0.12,
          chordsByBar: ["Em", "Bm"],
          notes: [{ startSec: 0, endSec: 0.5, durationSec: 0.5, midi: 64, pitch: "E4", confidence: 0.9 }],
          abcNotation: "X:1\nT:瑶族舞曲（小提琴主旋律）\nM:4/4\nL:1/16\nQ:1/4=92\nV:1 clef=treble name=\"Violin\"\nK:Em\n\"Em\"E4 G4 A4 B4 | \"Bm\"d4 B4 A4 G4 |]",
          musicXml: "<?xml version=\"1.0\"?><score-partwise version=\"4.0\"></score-partwise>",
        };
      },
    },
  );

  const messages = [];
  const events = [];
  const specialMessages = [];
  let state = { id: 7, userId: 42, title: "新对话", status: "ready", runVersion: 0 };
  const turnRepo = {
    async findOwnedConversation(u, c) { return u === 42 && c === 7 ? { ...state } : null; },
    async claimTurn(u, c, content, attachmentsList) {
      state = { ...state, status: "running", runVersion: state.runVersion + 1 };
      messages.push({ id: messages.length + 1, role: "user", content, attachmentsJson: JSON.stringify(attachmentsList) });
      return state.runVersion;
    },
    async recentMessages() { return [...messages]; },
    async appendEvent(_c, _v, eventType, data) {
      events.push({ id: events.length + 1, eventType, data });
      return events.length;
    },
    async startToolInvocation() { return true; },
    async finishToolInvocation() {},
    async saveSpecialMessage(_u, _c, _v, kind, payload) {
      specialMessages.push({ kind, payload });
    },
    async isCancellationRequested() { return false; },
    async cancelTurn() { return null; },
    async finishTurn(_u, _c, _v, answer) {
      state = { ...state, status: "ready" };
      messages.push({ id: messages.length + 1, role: "assistant", content: answer });
      return { answerEventId: events.length + 1, completeEventId: events.length + 2 };
    },
    async failTurn() { state = { ...state, status: "failed" }; return { errorEventId: 999 }; },
    async listEventsAfter() { return []; },
  };

  const runService = new AgentRunService(
    turnRepo,
    { async candidates() { return { managed: true, endpoints: [{ providerId: 1, baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", model: "gpt-4.1", apiStyle: "RESPONSES" }] }; } },
    { async ensureAvailable() { return true; }, async chargeTokens() {} },
    undefined, undefined, undefined,
    attachments,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined,
    audioService,
  );

  let modelTurn = 0;
  const seenPrompts = [];
  mock.method(globalThis, "fetch", async (_input, init) => {
    modelTurn++;
    const body = JSON.parse(init.body);
    seenPrompts.push(body);
    if (modelTurn === 1) {
      const sse = [
        `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", call_id: "call_music_1", name: "transcribe_music", arguments: JSON.stringify({ attachmentId: audio.id, instrument: "violin", title: "瑶族舞曲" }) } })}`,
        "data: [DONE]",
        "",
      ].join("\n\n");
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    }
    if (modelTurn === 2) {
      const abc = "X:1\nT:瑶族舞曲（小提琴五线谱）\nM:4/4\nL:1/16\nQ:1/4=92\nV:1 clef=treble name=\"Violin\"\nK:Em\nvE4 uG4 vA4 uB4 | vd4 uB4 vA4 uG4 |]";
      const sse = [
        `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", call_id: "call_art_1", name: "emit_artifact", arguments: JSON.stringify({ name: "瑶族舞曲-小提琴五线谱", files: [{ path: "瑶族舞曲-小提琴谱.abc", content: abc }, { path: "瑶族舞曲.musicxml", content: "<score-partwise version=\"4.0\"/>" }] }) } })}`,
        "data: [DONE]",
        "",
      ].join("\n\n");
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(
      'data: {"type":"response.output_text.delta","delta":"已根据上传的《瑶族舞曲.m4a》提取旋律并生成小提琴五线谱交付卡（E小调，4/4拍，约92 BPM），附带弓法标记与 MusicXML 文件。"}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } },
    );
  });

  const version = await runService.claimTurn(42, 7, "试试输出成小提琴五线谱", [audio]);
  const outcome = await runService.executeTurn(42, 7, version, () => {});
  assert.equal(outcome.ok, true);
  assert.equal(state.status, "ready");

  // First model call receives the explicit audio attachment descriptor instead of "附件无法读取".
  const firstUserText = seenPrompts[0].input.at(-1).content[0].text;
  assert.match(firstUserText, /音频附件：瑶族舞曲\.m4a（attachmentId: 1/);
  assert.doesNotMatch(firstUserText, /附件无法读取/);

  // Artifact card defaults to the .abc violin score with language="abc" for live staff preview.
  assert.equal(specialMessages.length, 1);
  assert.equal(specialMessages[0].kind, "artifact");
  assert.equal(specialMessages[0].payload.entry, "瑶族舞曲-小提琴谱.abc");
  assert.equal(specialMessages[0].payload.files[0].language, "abc");
});
