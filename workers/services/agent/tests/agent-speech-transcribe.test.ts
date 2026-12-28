import assert from "node:assert/strict";
import test from "node:test";
import { handleAgentSpeechRequest } from "../src/controllers/agent-speech-controller.js";
import { AgentAudioService } from "../src/services/agent-audio-service.js";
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
