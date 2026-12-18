import {
  AgentTtsProviderError,
  type AgentTtsProviderPort,
  type AgentTtsSynthesisInput,
} from "../interfaces/agent-tts.js";

const EDGE_TTS_TIMEOUT_MS = 20_000;

/**
 * Optional second provider: the owner's self-hosted Edge-TTS service.
 * Contract: POST {text, voice, rate} with a Bearer token, MP3 bytes back.
 * It only joins the chain when both URL and token are configured.
 */
export class EdgeAgentTtsMapper implements AgentTtsProviderPort {
  readonly name = "edge" as const;

  constructor(
    private readonly serviceUrl: string,
    private readonly serviceToken: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async synthesize(input: AgentTtsSynthesisInput): Promise<ArrayBuffer> {
    const timeout = AbortSignal.timeout(EDGE_TTS_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.fetchFn(this.serviceUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.serviceToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: input.text, voice: input.voice, rate: input.ratePercent }),
        signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
      });
    } catch {
      throw new AgentTtsProviderError("edge", "unavailable", "Edge-TTS 服务请求失败");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 429) {
        throw new AgentTtsProviderError("edge", "quota", "Edge-TTS 服务速率受限");
      }
      if (response.status === 401 || response.status === 403) {
        throw new AgentTtsProviderError("edge", "auth", "Edge-TTS 服务凭据无效");
      }
      throw new AgentTtsProviderError("edge", "unavailable", "Edge-TTS 服务暂不可用");
    }
    const audio = await response.arrayBuffer();
    if (audio.byteLength === 0) {
      throw new AgentTtsProviderError("edge", "unavailable", "Edge-TTS 服务返回了空音频");
    }
    return audio;
  }
}
