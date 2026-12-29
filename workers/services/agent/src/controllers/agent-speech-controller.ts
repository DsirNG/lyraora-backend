import { apiError, jsonResponse } from "@dinqor/worker-runtime";
import type { AgentModelGateway } from "../interfaces/agent-model-gateway.js";
import { AgentAudioError, AgentAudioService } from "../services/agent-audio-service.js";

type UserResolver = () => Promise<number | Response>;
const MAX_SPEECH_BYTES = 20 * 1024 * 1024 + 128 * 1024;

function success(data: unknown): Response {
  return jsonResponse({ code: 200, message: "success", data });
}

async function boundedBody(request: Request): Promise<Uint8Array | Response> {
  const contentLength = request.headers.get("content-length");
  if (contentLength && (!/^\d+$/.test(contentLength) || Number(contentLength) > MAX_SPEECH_BYTES)) {
    return apiError(413, "单个附件不能超过20MB");
  }
  if (!request.body) return apiError(400, "请求内容为空");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_SPEECH_BYTES) {
        await reader.cancel();
        return apiError(413, "单个附件不能超过20MB");
      }
      chunks.push(value);
    }
  } catch {
    return apiError(400, "请求格式不正确");
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Handles authenticated browser microphone audio upload & speech-to-text transcription. */
export async function handleAgentSpeechRequest(
  request: Request,
  audioService: AgentAudioService,
  modelGateway: AgentModelGateway,
  resolveUser: UserResolver,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== "/api/agent/speech/transcribe" || request.method !== "POST") return null;

  const userId = await resolveUser();
  if (userId instanceof Response) return userId;

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data;")) {
    return apiError(400, "请求格式不正确");
  }

  const bytes = await boundedBody(request);
  if (bytes instanceof Response) return bytes;

  let form: FormData;
  try {
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    form = await new Response(buffer, { headers: { "content-type": contentType } }).formData();
  } catch {
    return apiError(400, "请求格式不正确");
  }

  const file = form.get("file");
  if (!(file instanceof File)) return apiError(400, "请求内容为空");
  const rawLang = form.get("language");
  const language = typeof rawLang === "string" ? rawLang.trim() : undefined;

  try {
    const endpoints = audioService.hasPrimarySpeechProvider()
      ? []
      : (await modelGateway.candidates()).endpoints;
    const audioBytes = new Uint8Array(await file.arrayBuffer());
    const result = await audioService.transcribeUploadedAudio(
      {
        bytes: audioBytes,
        name: file.name || "voice.webm",
        contentType: file.type || "audio/webm",
        language,
      },
      endpoints,
      request.signal,
    );
    return success(result);
  } catch (error) {
    if (error instanceof AgentAudioError) return apiError(error.status, error.message);
    return apiError(503, "语音转写服务暂不可用");
  }
}
