import { apiError } from "@dinqor/worker-runtime";
import { AgentTtsError, type AgentTtsService } from "../services/agent-tts-service.js";

const MAX_BODY_BYTES = 65_536;

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  if (!request.body) throw new AgentTtsError(400, "请求内容不能为空");
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let length = 0;
  let content = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > MAX_BODY_BYTES) throw new AgentTtsError(413, "请求内容过大");
      content += decoder.decode(chunk.value, { stream: true });
    }
    const parsed = JSON.parse(content + decoder.decode()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AgentTtsError(400, "请求内容格式不正确");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof AgentTtsError) throw error;
    throw new AgentTtsError(400, "请求内容格式不正确");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * POST /api/agent/tts/synthesize — click-to-play voice for one agent reply.
 * Success is raw MP3 bytes; every failure uses the shared error shape so
 * the frontend can fall back to browser speechSynthesis.
 */
export async function handleAgentTtsRequest(
  request: Request,
  service: AgentTtsService,
  resolveUser: () => Promise<number | Response>,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path !== "/api/agent/tts/synthesize") return null;
  if (request.method !== "POST") return apiError(405, "请求方法不支持");
  const userId = await resolveUser();
  if (userId instanceof Response) return userId;
  try {
    const body = await readJsonBody(request);
    const result = await service.synthesize(userId, {
      text: body.text,
      voice: body.voice,
      rate: body.rate,
      signal: request.signal,
    });
    return new Response(result.audio, {
      status: 200,
      headers: {
        "content-type": "audio/mpeg",
        "cache-control": "private, no-store",
        "x-tts-provider": result.provider,
        "x-tts-chars": String(result.chars),
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof AgentTtsError) return apiError(error.status, error.message);
    console.warn("agent.tts.unexpected_failure");
    return apiError(503, "语音合成暂不可用");
  }
}
