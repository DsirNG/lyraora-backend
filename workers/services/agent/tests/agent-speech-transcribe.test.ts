import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import { handleAgentSpeechRequest } from "../src/controllers/agent-speech-controller.js";
import { AgentAudioError, AgentAudioService } from "../src/services/agent-audio-service.js";
import {
  buildTencentTc3Headers,
  resolveTencentAsrPort,
  TencentAsrMapper,
} from "../src/mappers/tencent-asr-mapper.js";
import type { AgentAttachmentService } from "../src/services/agent-attachment-service.js";
import type { AgentModelGateway } from "../src/interfaces/agent-model-gateway.js";

test("handleAgentSpeechRequest requires auth, validates audio file, and returns transcribed text", async () => {
  const audioService = new AgentAudioService(
    {} as AgentAttachmentService,
    {
      async transcribeSpeech(_endpoint, input) {
        assert.equal(input.name, "voice.webm");
        assert.equal(input.language, "zh");
        assert.ok(input.bytes.byteLength > 0);
        return { text: "帮我生成十二页年度复盘", language: "zh", durationSec: 1.5, model: "gpt-4o-mini-transcribe" };
      },
      async understandAudio() {
        throw new Error("unused");
      },
    },
  );
  const modelGateway: AgentModelGateway = {
    async candidates() {
      return {
        managed: true,
        endpoints: [{
          providerId: 1,
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-test",
          model: "gpt-4o",
          apiStyle: "RESPONSES",
        }],
      };
    },
  };

  const unauthorized = await handleAgentSpeechRequest(
    new Request("https://agent.internal/api/agent/speech/transcribe", { method: "POST" }),
    audioService,
    modelGateway,
    async () => new Response(JSON.stringify({ code: 401, message: "Unauthorized" }), { status: 401 }),
  );
  assert.equal(unauthorized?.status, 401);

  const form = new FormData();
  form.set("file", new File([new Uint8Array([1, 2, 3, 4])], "voice.webm", { type: "audio/webm" }));
  form.set("language", "zh");

  const ok = await handleAgentSpeechRequest(
    new Request("https://agent.internal/api/agent/speech/transcribe", { method: "POST", body: form }),
    audioService,
    modelGateway,
    async () => 42,
  );
  assert.equal(ok?.status, 200);
  const body = await ok!.json() as { code: number; data: { text: string; model: string } };
  assert.equal(body.code, 200);
  assert.equal(body.data.text, "帮我生成十二页年度复盘");
  assert.equal(body.data.model, "gpt-4o-mini-transcribe");

  const invalid = await handleAgentSpeechRequest(
    new Request("https://agent.internal/api/agent/speech/transcribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
    audioService,
    modelGateway,
    async () => 42,
  );
  assert.equal(invalid?.status, 400);
});

test("buildTencentTc3Headers matches Node crypto TC3-HMAC-SHA256 reference signature", async () => {
  const config = {
    secretId: "AKIDtestsecretid",
    secretKey: "testsecretkey",
    region: "ap-singapore",
    endpoint: "asr.ap-singapore.tencentcloudapi.com",
    engine: "16k_zh",
  };
  const payload = JSON.stringify({ ProjectId: 0, SubServiceType: 2, EngSerViceType: "16k_zh" });
  const nowMs = Date.UTC(2026, 11, 28, 9, 0, 0);
  const headers = await buildTencentTc3Headers(config, payload, nowMs);

  const timestamp = String(Math.floor(nowMs / 1000));
  const date = "2026-12-28";
  const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
  const hmac = (k: Buffer | string, m: string) => createHmac("sha256", k).update(m).digest();
  const canonicalRequest = [
    "POST",
    "/",
    "",
    "content-type:application/json; charset=utf-8\nhost:asr.ap-singapore.tencentcloudapi.com\nx-tc-action:sentencerecognition\n",
    "content-type;host;x-tc-action",
    sha256(payload),
  ].join("\n");
  const scope = `${date}/asr/tc3_request`;
  const stringToSign = `TC3-HMAC-SHA256\n${timestamp}\n${scope}\n${sha256(canonicalRequest)}`;
  const secretSigning = hmac(hmac(hmac(`TC3${config.secretKey}`, date), "asr"), "tc3_request");
  const expectedSig = createHmac("sha256", secretSigning).update(stringToSign).digest("hex");

  assert.equal(
    headers.Authorization,
    `TC3-HMAC-SHA256 Credential=${config.secretId}/${scope}, SignedHeaders=content-type;host;x-tc-action, Signature=${expectedSig}`,
  );
  assert.equal(headers["X-TC-Action"], "SentenceRecognition");
  assert.equal(headers["X-TC-Version"], "2019-06-14");
  assert.equal(headers["X-TC-Region"], "ap-singapore");
  assert.equal(headers["X-TC-Timestamp"], timestamp);
});

test("TencentAsrMapper transcribes WAV, encodes large payloads safely, and skips LLM gateway", async () => {
  let seenUrl = "";
  let seenHeaders: Record<string, string> = {};
  let seenBody: Record<string, unknown> = {};
  const transport: typeof fetch = async (input, init) => {
    seenUrl = String(input);
    seenHeaders = Object.fromEntries(new Headers(init?.headers).entries());
    seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({
      Response: { Result: "  你好，帮我生成 PPT。  ", AudioDuration: 1850, RequestId: "req-1" },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  const port = resolveTencentAsrPort({
    TENCENT_ASR_ENABLED: "true",
    TENCENT_ASR_SECRET_ID: "AKIDdemo123",
    TENCENT_ASR_SECRET_KEY: "SECRETdemo456",
    TENCENT_ASR_REGION: "ap-singapore",
    TENCENT_ASR_ENDPOINT: "",
    TENCENT_ASR_ENGINE: "16k_zh",
  }, transport);
  assert.ok(port);

  const audioService = new AgentAudioService(
    {} as AgentAttachmentService,
    {
      async transcribeSpeech() {
        throw new Error("OpenAI audio should not be called when Tencent ASR is enabled");
      },
      async understandAudio() {
        throw new Error("unused");
      },
    },
    undefined,
    { speechAsr: port },
  );

  let gatewayCalled = false;
  const modelGateway: AgentModelGateway = {
    async candidates() {
      gatewayCalled = true;
      throw new Error("gateway should be bypassed");
    },
  };

  const largeWav = new Uint8Array(120_000);
  largeWav.set([0x52, 0x49, 0x46, 0x46]);
  const form = new FormData();
  form.set("file", new File([largeWav], "voice-dictation.wav", { type: "audio/wav" }));
  form.set("language", "zh");

  const res = await handleAgentSpeechRequest(
    new Request("https://agent.internal/api/agent/speech/transcribe", { method: "POST", body: form }),
    audioService,
    modelGateway,
    async () => 7,
  );
  assert.equal(gatewayCalled, false);
  assert.equal(res?.status, 200);
  const body = await res!.json() as { code: number; data: { text: string; durationSec: number; model: string; language: string } };
  assert.equal(body.code, 200);
  assert.equal(body.data.text, "你好，帮我生成 PPT。");
  assert.equal(body.data.durationSec, 1.85);
  assert.equal(body.data.language, "zh");
  assert.equal(body.data.model, "tencent:16k_zh");
  assert.equal(seenUrl, "https://asr.ap-singapore.tencentcloudapi.com/");
  assert.equal(seenHeaders["x-tc-action"], "SentenceRecognition");
  assert.equal(seenBody.SubServiceType, 2);
  assert.equal(seenBody.EngSerViceType, "16k_zh");
  assert.equal(seenBody.SourceType, 1);
  assert.equal(seenBody.VoiceFormat, "wav");
  assert.equal(seenBody.DataLen, largeWav.byteLength);
  assert.equal(Buffer.from(String(seenBody.Data), "base64").byteLength, largeWav.byteLength);
});

test("TencentAsrMapper validates limits, formats, endpoints, and masks secrets on errors", async () => {
  assert.equal(resolveTencentAsrPort({ TENCENT_ASR_ENABLED: "false" }), undefined);

  const missingKeys = resolveTencentAsrPort({ TENCENT_ASR_ENABLED: "true", TENCENT_ASR_SECRET_ID: "", TENCENT_ASR_SECRET_KEY: "" });
  await assert.rejects(
    () => missingKeys!.transcribe({ bytes: new Uint8Array([1]), format: "wav" }),
    (err: unknown) => err instanceof AgentAudioError && err.status === 503 && err.code === "TENCENT_ASR_MISCONFIGURED",
  );

  const badEndpoint = resolveTencentAsrPort({
    TENCENT_ASR_ENABLED: "true",
    TENCENT_ASR_SECRET_ID: "id",
    TENCENT_ASR_SECRET_KEY: "key",
    TENCENT_ASR_ENDPOINT: "https://evil.example.com",
  });
  await assert.rejects(
    () => badEndpoint!.transcribe({ bytes: new Uint8Array([1]), format: "wav" }),
    (err: unknown) => err instanceof AgentAudioError && err.code === "TENCENT_ASR_INVALID_ENDPOINT",
  );

  const mapper = new TencentAsrMapper({
    secretId: "AKID_TOP_SECRET",
    secretKey: "KEY_TOP_SECRET",
    region: "ap-guangzhou",
    endpoint: "asr.tencentcloudapi.com",
    engine: "16k_zh",
  }, async () => new Response(JSON.stringify({
    Response: { Error: { Code: "AuthFailure.SecretIdNotFound", Message: "AKID_TOP_SECRET KEY_TOP_SECRET" } },
  }), { status: 200 }));

  await assert.rejects(
    () => mapper.transcribe({ bytes: new Uint8Array(2 * 1024 * 1024 + 1), format: "wav" }),
    (err: unknown) => err instanceof AgentAudioError && err.status === 413 && err.code === "AUDIO_TOO_LARGE",
  );
  await assert.rejects(
    () => mapper.transcribe({ bytes: new Uint8Array([1, 2]), format: "webm" }),
    (err: unknown) => err instanceof AgentAudioError && err.status === 400 && err.code === "UNSUPPORTED_AUDIO_FORMAT",
  );
  await assert.rejects(
    () => mapper.transcribe({ bytes: new Uint8Array([1, 2]), format: "wav" }),
    (err: unknown) =>
      err instanceof AgentAudioError
      && err.status === 502
      && err.code === "TENCENT_ASR_AUTH_FAILED"
      && !err.message.includes("AKID_TOP_SECRET")
      && !err.message.includes("KEY_TOP_SECRET"),
  );
});
