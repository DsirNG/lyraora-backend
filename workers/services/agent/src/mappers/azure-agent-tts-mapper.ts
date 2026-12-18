import {
  AgentTtsProviderError,
  type AgentTtsProviderPort,
  type AgentTtsSynthesisInput,
  type AgentTtsVoice,
} from "../interfaces/agent-tts.js";

const AZURE_TTS_TIMEOUT_MS = 15_000;

export function escapeSsmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Builds the SSML document Azure Speech expects for one neural voice. */
export function buildAzureSsml(text: string, voice: AgentTtsVoice, ratePercent: number): string {
  const lang = voice.slice(0, 5);
  const rate = ratePercent > 0 ? `+${ratePercent}%` : `${ratePercent}%`;
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}">`
    + `<voice name="${voice}"><prosody rate="${rate}">${escapeSsmlText(text)}</prosody></voice></speak>`;
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * Azure AI Speech REST adapter (Free F0 friendly: plain HTTPS, no SDK).
 * Vendor bodies are never read into errors, so keys and vendor detail
 * cannot leak through the public API.
 */
export class AzureAgentTtsMapper implements AgentTtsProviderPort {
  readonly name = "azure" as const;

  constructor(
    private readonly key: string,
    private readonly region: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async synthesize(input: AgentTtsSynthesisInput): Promise<ArrayBuffer> {
    let response: Response;
    try {
      response = await this.fetchFn(
        `https://${this.region}.tts.speech.microsoft.com/cognitiveservices/v1`,
        {
          method: "POST",
          headers: {
            "Ocp-Apim-Subscription-Key": this.key,
            "Content-Type": "application/ssml+xml",
            "X-Microsoft-OutputFormat": "audio-24khz-48kbitrate-mono-mp3",
            "User-Agent": "DinQorAI-Agent-TTS",
          },
          body: buildAzureSsml(input.text, input.voice, input.ratePercent),
          signal: withTimeout(input.signal, AZURE_TTS_TIMEOUT_MS),
        },
      );
    } catch {
      throw new AgentTtsProviderError("azure", "unavailable", "Azure Speech 请求失败");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 429) {
        throw new AgentTtsProviderError("azure", "quota", "Azure Speech 额度或速率受限");
      }
      if (response.status === 401 || response.status === 403) {
        throw new AgentTtsProviderError("azure", "auth", "Azure Speech 凭据无效");
      }
      if (response.status === 400) {
        throw new AgentTtsProviderError("azure", "invalid", "Azure Speech 拒绝了合成请求");
      }
      throw new AgentTtsProviderError("azure", "unavailable", "Azure Speech 暂不可用");
    }
    const audio = await response.arrayBuffer();
    if (audio.byteLength === 0) {
      throw new AgentTtsProviderError("azure", "unavailable", "Azure Speech 返回了空音频");
    }
    return audio;
  }
}
