import type {
  AgentOpenAiAudioPort,
  AudioUnderstandingResult,
  SpeechTranscriptionResult,
  TranscribedAudioSegment,
} from "../interfaces/agent-audio.js";
import type { AgentModelEndpoint } from "../interfaces/agent-model-gateway.js";
import { AgentAudioError } from "../services/agent-audio-service.js";

const TRANSCRIPTION_TIMEOUT_MS = 75_000;
const UNDERSTAND_TIMEOUT_MS = 75_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

function encodeBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
    let binary = "";
    for (let i = 0; i < slice.byteLength; i++) {
      binary += String.fromCharCode(slice[i]);
    }
    parts.push(binary);
  }
  return btoa(parts.join(""));
}

async function readBoundedJson(response: Response): Promise<Record<string, unknown>> {
  if (!response.body) throw new AgentAudioError("AUDIO_UPSTREAM_INVALID", "音频模型返回了空响应", 502, true);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new AgentAudioError("AUDIO_UPSTREAM_INVALID", "音频模型响应过大", 502, false);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new AgentAudioError("AUDIO_UPSTREAM_INVALID", "音频模型返回格式无效", 502, true);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AgentAudioError("AUDIO_UPSTREAM_INVALID", "音频模型返回结构无效", 502, true);
  }
  return parsed as Record<string, unknown>;
}

function buildEndpointUrl(baseUrl: string, suffix: string): URL {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  return new URL(`${clean}${suffix}`);
}

export class OpenAiAgentAudioMapper implements AgentOpenAiAudioPort {
  constructor(private readonly transport: typeof fetch = fetch.bind(globalThis)) {}

  async transcribeSpeech(
    endpoint: AgentModelEndpoint,
    input: {
      bytes: Uint8Array;
      name: string;
      contentType: string;
      language?: string;
      prompt?: string;
      model?: string;
    },
    signal?: AbortSignal,
  ): Promise<SpeechTranscriptionResult> {
    const candidates = input.model
      ? [{ model: input.model, format: "json" as const }]
      : [
        { model: "gpt-4o-mini-transcribe", format: "json" as const },
        { model: "whisper-1", format: "verbose_json" as const },
      ];

    let lastError: AgentAudioError | undefined;
    for (const candidate of candidates) {
      signal?.throwIfAborted();
      const form = new FormData();
      const buffer = new ArrayBuffer(input.bytes.byteLength);
      new Uint8Array(buffer).set(input.bytes);
      form.set("file", new Blob([buffer], { type: input.contentType || "application/octet-stream" }), input.name);
      form.set("model", candidate.model);
      form.set("response_format", candidate.format);
      if (input.language) form.set("language", input.language);
      if (input.prompt) form.set("prompt", input.prompt.slice(0, 500));

      const timeout = AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS);
      const mergedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let response: Response;
      try {
        response = await this.transport(buildEndpointUrl(endpoint.baseUrl, "/audio/transcriptions"), {
          method: "POST",
          headers: { authorization: `Bearer ${endpoint.apiKey}` },
          body: form,
          redirect: "manual",
          signal: mergedSignal,
        });
      } catch {
        signal?.throwIfAborted();
        lastError = new AgentAudioError("AUDIO_TRANSCRIBE_UNAVAILABLE", "语音转写服务请求超时或网络异常", 503, true);
        continue;
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        // Fall back from gpt-4o-mini-transcribe to whisper-1 when a compatible gateway only exposes whisper-1.
        if ((response.status === 400 || response.status === 404 || response.status === 422) && candidates.length > 1) {
          lastError = new AgentAudioError("AUDIO_MODEL_UNSUPPORTED", "当前模型网关不支持该语音转写模型", 502, false);
          continue;
        }
        if (response.status === 401 || response.status === 403) {
          throw new AgentAudioError("AUDIO_AUTH_FAILED", "语音服务凭据无效，请联系管理员", 502, false);
        }
        if (response.status === 429) {
          throw new AgentAudioError("AUDIO_RATE_LIMITED", "语音识别服务繁忙，请稍后重试", 429, true);
        }
        throw new AgentAudioError("AUDIO_TRANSCRIBE_FAILED", "语音转写服务暂不可用", 502, response.status >= 500);
      }

      const payload = await readBoundedJson(response);
      const text = typeof payload.text === "string" ? payload.text.trim() : "";
      const segments: TranscribedAudioSegment[] = Array.isArray(payload.segments)
        ? payload.segments.flatMap((seg): TranscribedAudioSegment[] => {
          if (!seg || typeof seg !== "object") return [];
          const item = seg as Record<string, unknown>;
          const segText = typeof item.text === "string" ? item.text.trim() : "";
          const startSec = typeof item.start === "number" && Number.isFinite(item.start) ? Math.round(item.start * 100) / 100 : 0;
          const endSec = typeof item.end === "number" && Number.isFinite(item.end) ? Math.round(item.end * 100) / 100 : startSec;
          return segText ? [{ startSec, endSec, text: segText }] : [];
        }).slice(0, 120)
        : [];
      return {
        text,
        ...(typeof payload.language === "string" && payload.language ? { language: payload.language } : {}),
        ...(typeof payload.duration === "number" && Number.isFinite(payload.duration)
          ? { durationSec: Math.round(payload.duration * 100) / 100 }
          : {}),
        ...(segments.length > 0 ? { segments } : {}),
        model: candidate.model,
      };
    }
    throw lastError ?? new AgentAudioError("AUDIO_TRANSCRIBE_FAILED", "语音转写失败", 502, true);
  }

  async understandAudio(
    endpoint: AgentModelEndpoint,
    input: {
      audioBytes: Uint8Array;
      format: "mp3" | "wav";
      prompt: string;
      model?: string;
    },
    signal?: AbortSignal,
  ): Promise<AudioUnderstandingResult> {
    const models = input.model
      ? [input.model]
      : ["gpt-4o-audio-preview", "gpt-4o-mini-audio-preview"];
    const encodedAudio = encodeBase64(input.audioBytes);

    let lastError: AgentAudioError | undefined;
    for (const model of models) {
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(UNDERSTAND_TIMEOUT_MS);
      const mergedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let response: Response;
      try {
        response = await this.transport(buildEndpointUrl(endpoint.baseUrl, "/chat/completions"), {
          method: "POST",
          headers: {
            authorization: `Bearer ${endpoint.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model,
            modalities: ["text"],
            messages: [
              {
                role: "system",
                content: "你是严谨的音频分析助手。客观描述你真实听到的语音内容、语气情绪、声学特征、乐器编制、速度律动与音乐风格；听不清或不存在的内容直说不确定，绝不凭文件名臆造具体音符序列。",
              },
              {
                role: "user",
                content: [
                  { type: "text", text: input.prompt },
                  { type: "input_audio", input_audio: { data: encodedAudio, format: input.format } },
                ],
              },
            ],
          }),
          redirect: "manual",
          signal: mergedSignal,
        });
      } catch {
        signal?.throwIfAborted();
        lastError = new AgentAudioError("AUDIO_UNDERSTAND_UNAVAILABLE", "音频理解模型请求超时或网络异常", 503, true);
        continue;
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if ((response.status === 400 || response.status === 404 || response.status === 422) && models.length > 1) {
          lastError = new AgentAudioError("AUDIO_MODEL_UNSUPPORTED", "当前模型网关未启用 input_audio 音频理解模型", 502, false);
          continue;
        }
        if (response.status === 401 || response.status === 403) {
          throw new AgentAudioError("AUDIO_AUTH_FAILED", "音频模型凭据无效，请联系管理员", 502, false);
        }
        if (response.status === 429) {
          throw new AgentAudioError("AUDIO_RATE_LIMITED", "音频理解模型服务繁忙，请稍后重试", 429, true);
        }
        throw new AgentAudioError("AUDIO_UNDERSTAND_FAILED", "音频理解服务暂不可用", 502, response.status >= 500);
      }

      const payload = await readBoundedJson(response);
      const choices = Array.isArray(payload.choices) ? payload.choices : [];
      const first = choices[0] && typeof choices[0] === "object" ? (choices[0] as Record<string, unknown>) : undefined;
      const message = first?.message && typeof first.message === "object" ? (first.message as Record<string, unknown>) : undefined;
      const analysis = typeof message?.content === "string" ? message.content.trim() : "";
      if (!analysis) {
        lastError = new AgentAudioError("AUDIO_UPSTREAM_INVALID", "音频理解模型未返回有效描述", 502, true);
        continue;
      }
      const rawUsage = payload.usage && typeof payload.usage === "object" ? (payload.usage as Record<string, unknown>) : undefined;
      const inputTokens = typeof rawUsage?.prompt_tokens === "number" && rawUsage.prompt_tokens >= 0 ? Math.floor(rawUsage.prompt_tokens) : 0;
      const outputTokens = typeof rawUsage?.completion_tokens === "number" && rawUsage.completion_tokens >= 0 ? Math.floor(rawUsage.completion_tokens) : 0;
      return {
        analysis,
        model,
        usage: { inputTokens, outputTokens, cachedTokens: 0 },
      };
    }
    throw lastError ?? new AgentAudioError("AUDIO_UNDERSTAND_FAILED", "音频理解失败", 502, true);
  }
}
