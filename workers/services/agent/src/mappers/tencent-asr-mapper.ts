import type { AgentSpeechAsrPort, SpeechTranscriptionResult } from "../interfaces/agent-audio.js";
import type { AgentEnvironment } from "../interfaces/agent-environment.js";
import { AgentAudioError } from "../services/agent-audio-service.js";

const SERVICE = "asr";
const ACTION = "SentenceRecognition";
const VERSION = "2019-06-14";
const CONTENT_TYPE = "application/json; charset=utf-8";
const SIGNED_HEADERS = "content-type;host;x-tc-action";
const DEFAULT_REGION = "ap-singapore";
const DEFAULT_ENGINE = "16k_zh";
const MAX_TENCENT_AUDIO_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const TRANSCRIPTION_TIMEOUT_MS = 30_000;
const ALLOWED_ENDPOINT_PATTERN = /^asr(?:\.[a-z0-9-]+)?\.tencentcloudapi\.com$/;
const ALLOWED_ENGINE_PATTERN = /^[a-z0-9_]{3,32}$/i;
const ALLOWED_REGION_PATTERN = /^[a-z]{2}-[a-z0-9-]+$/;
const SUPPORTED_VOICE_FORMATS = new Set([
  "wav",
  "pcm",
  "ogg-opus",
  "speex",
  "silk",
  "mp3",
  "m4a",
  "aac",
  "amr",
]);

const encoder = new TextEncoder();

export interface TencentAsrConfig {
  secretId: string;
  secretKey: string;
  region: string;
  endpoint: string;
  engine: string;
}

function normalizeEndpointHost(raw: string | undefined, region: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return region === "ap-guangzhou"
      ? "asr.tencentcloudapi.com"
      : `asr.${region}.tencentcloudapi.com`;
  }
  const candidate = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new AgentAudioError("TENCENT_ASR_INVALID_ENDPOINT", "腾讯云语音识别接入域名配置无效", 503, false);
  }
  if (parsed.protocol !== "https:" || !ALLOWED_ENDPOINT_PATTERN.test(parsed.hostname.toLowerCase())) {
    throw new AgentAudioError("TENCENT_ASR_INVALID_ENDPOINT", "腾讯云语音识别接入域名必须是 asr*.tencentcloudapi.com", 503, false);
  }
  return parsed.hostname.toLowerCase();
}

function normalizeRegion(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim().toLowerCase();
  if (!trimmed) return DEFAULT_REGION;
  if (!ALLOWED_REGION_PATTERN.test(trimmed)) {
    throw new AgentAudioError("TENCENT_ASR_INVALID_REGION", "腾讯云语音识别地域配置无效", 503, false);
  }
  return trimmed;
}

function normalizeEngine(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return DEFAULT_ENGINE;
  if (!ALLOWED_ENGINE_PATTERN.test(trimmed)) {
    throw new AgentAudioError("TENCENT_ASR_INVALID_ENGINE", "腾讯云语音识别引擎类型配置无效", 503, false);
  }
  return trimmed;
}

/**
 * Resolves Tencent Cloud ASR configuration from resolved agent runtime settings.
 * Returns null when disabled; throws a clean AgentAudioError when enabled with incomplete credentials.
 */
export function resolveTencentAsrPort(
  env: Pick<
    AgentEnvironment,
    | "TENCENT_ASR_ENABLED"
    | "TENCENT_ASR_SECRET_ID"
    | "TENCENT_ASR_SECRET_KEY"
    | "TENCENT_ASR_REGION"
    | "TENCENT_ASR_ENDPOINT"
    | "TENCENT_ASR_ENGINE"
  >,
  transport?: typeof fetch,
): AgentSpeechAsrPort | undefined {
  if (env.TENCENT_ASR_ENABLED !== "true") return undefined;
  const secretId = (env.TENCENT_ASR_SECRET_ID ?? "").trim();
  const secretKey = (env.TENCENT_ASR_SECRET_KEY ?? "").trim();
  if (!secretId || !secretKey) {
    return {
      async transcribe() {
        throw new AgentAudioError(
          "TENCENT_ASR_MISCONFIGURED",
          "腾讯云语音识别已启用，但尚未在管理端配置 SecretId 或 SecretKey",
          503,
          false,
        );
      },
    };
  }
  let config: TencentAsrConfig;
  try {
    const region = normalizeRegion(env.TENCENT_ASR_REGION);
    config = {
      secretId,
      secretKey,
      region,
      endpoint: normalizeEndpointHost(env.TENCENT_ASR_ENDPOINT, region),
      engine: normalizeEngine(env.TENCENT_ASR_ENGINE),
    };
  } catch (error) {
    return {
      async transcribe() {
        throw error;
      },
    };
  }
  return new TencentAsrMapper(config, transport);
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return toHex(new Uint8Array(digest));
}

async function hmacSha256(key: Uint8Array, message: string): Promise<Uint8Array> {
  const rawKey = new Uint8Array(key.byteLength);
  rawKey.set(key);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    rawKey,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message));
  return new Uint8Array(signature);
}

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

function normalizeVoiceFormat(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === "ogg" || lower === "oga" || lower === "opus") return "ogg-opus";
  return lower;
}

function sanitizeCode(raw: unknown): string {
  const code = typeof raw === "string" ? raw.trim() : "";
  return /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : "UNKNOWN";
}

async function readBoundedJson(response: Response): Promise<Record<string, unknown>> {
  if (!response.body) {
    throw new AgentAudioError("TENCENT_ASR_INVALID_RESPONSE", "腾讯云语音识别返回了空响应", 502, true);
  }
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
        throw new AgentAudioError("TENCENT_ASR_INVALID_RESPONSE", "腾讯云语音识别响应过大", 502, false);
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
    throw new AgentAudioError("TENCENT_ASR_INVALID_RESPONSE", "腾讯云语音识别返回格式无效", 502, true);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AgentAudioError("TENCENT_ASR_INVALID_RESPONSE", "腾讯云语音识别返回结构无效", 502, true);
  }
  return parsed as Record<string, unknown>;
}

/** Builds TC3-HMAC-SHA256 Authorization and required headers using Web Crypto. */
export async function buildTencentTc3Headers(
  config: TencentAsrConfig,
  payload: string,
  nowMs = Date.now(),
): Promise<Record<string, string>> {
  const timestamp = Math.floor(nowMs / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const canonicalHeaders = [
    `content-type:${CONTENT_TYPE}`,
    `host:${config.endpoint}`,
    `x-tc-action:${ACTION.toLowerCase()}`,
  ].join("\n") + "\n";
  const hashedPayload = await sha256Hex(payload);
  const canonicalRequest = [
    "POST",
    "/",
    "",
    canonicalHeaders,
    SIGNED_HEADERS,
    hashedPayload,
  ].join("\n");
  const credentialScope = `${date}/${SERVICE}/tc3_request`;
  const stringToSign = [
    "TC3-HMAC-SHA256",
    String(timestamp),
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");
  const secretDate = await hmacSha256(encoder.encode(`TC3${config.secretKey}`), date);
  const secretService = await hmacSha256(secretDate, SERVICE);
  const secretSigning = await hmacSha256(secretService, "tc3_request");
  const signature = toHex(await hmacSha256(secretSigning, stringToSign));

  return {
    Authorization: `TC3-HMAC-SHA256 Credential=${config.secretId}/${credentialScope}, SignedHeaders=${SIGNED_HEADERS}, Signature=${signature}`,
    "Content-Type": CONTENT_TYPE,
    Host: config.endpoint,
    "X-TC-Action": ACTION,
    "X-TC-Version": VERSION,
    "X-TC-Timestamp": String(timestamp),
    "X-TC-Region": config.region,
  };
}

function mapTencentError(rawError: Record<string, unknown>): AgentAudioError {
  const code = sanitizeCode(rawError.Code);
  if (code.startsWith("AuthFailure.")) {
    return new AgentAudioError(
      "TENCENT_ASR_AUTH_FAILED",
      "腾讯云语音识别凭据无效，请检查管理端配置",
      502,
      false,
    );
  }
  if (
    code === "FailedOperation.NoFreeAmount"
    || code.startsWith("RequestLimitExceeded")
    || code.startsWith("LimitExceeded.")
  ) {
    return new AgentAudioError(
      "TENCENT_ASR_QUOTA_EXCEEDED",
      "腾讯云语音识别额度已用完或请求过于频繁",
      429,
      true,
    );
  }
  if (
    code.startsWith("InvalidParameter")
    || code.startsWith("UnsupportedOperation")
    || code === "FailedOperation.ErrorRecognize"
  ) {
    return new AgentAudioError(
      "TENCENT_ASR_INVALID_AUDIO",
      "音频格式不受支持或无法识别，请重试",
      400,
      false,
    );
  }
  return new AgentAudioError(
    "TENCENT_ASR_FAILED",
    `腾讯云语音识别失败（${code}）`,
    502,
    true,
  );
}

/** Pure Web Crypto + fetch client for Tencent Cloud ASR SentenceRecognition (v2019-06-14). */
export class TencentAsrMapper implements AgentSpeechAsrPort {
  constructor(
    private readonly config: TencentAsrConfig,
    private readonly transport: typeof fetch = fetch.bind(globalThis),
    private readonly now: () => number = () => Date.now(),
  ) {}

  async transcribe(
    input: {
      bytes: Uint8Array;
      format: string;
      language?: string;
    },
    signal?: AbortSignal,
  ): Promise<SpeechTranscriptionResult> {
    if (!input.bytes.byteLength) {
      throw new AgentAudioError("INVALID_AUDIO", "请求内容为空", 400, false);
    }
    if (input.bytes.byteLength > MAX_TENCENT_AUDIO_BYTES) {
      throw new AgentAudioError("AUDIO_TOO_LARGE", "录音请控制在 60 秒以内", 413, false);
    }
    const voiceFormat = normalizeVoiceFormat(input.format);
    if (!SUPPORTED_VOICE_FORMATS.has(voiceFormat)) {
      throw new AgentAudioError(
        "UNSUPPORTED_AUDIO_FORMAT",
        "当前录音格式暂不被腾讯云语音识别支持，请刷新页面后重试",
        400,
        false,
      );
    }

    const nowMs = this.now();
    const payload = JSON.stringify({
      ProjectId: 0,
      SubServiceType: 2,
      EngSerViceType: this.config.engine,
      SourceType: 1,
      VoiceFormat: voiceFormat,
      UsrAudioKey: `voice-${nowMs}-${Math.random().toString(36).slice(2, 8)}`,
      Data: encodeBase64(input.bytes),
      DataLen: input.bytes.byteLength,
    });
    const headers = await buildTencentTc3Headers(this.config, payload, nowMs);
    const timeout = AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS);
    const mergedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;

    let response: Response;
    try {
      response = await this.transport(`https://${this.config.endpoint}/`, {
        method: "POST",
        headers,
        body: payload,
        redirect: "manual",
        signal: mergedSignal,
      });
    } catch {
      signal?.throwIfAborted();
      throw new AgentAudioError("TENCENT_ASR_UNAVAILABLE", "腾讯云语音识别服务请求超时或网络异常", 503, true);
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new AgentAudioError("TENCENT_ASR_UNAVAILABLE", `腾讯云语音识别服务异常（HTTP ${response.status}）`, 502, response.status >= 500);
    }

    const json = await readBoundedJson(response);
    const body = json.Response;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new AgentAudioError("TENCENT_ASR_INVALID_RESPONSE", "腾讯云语音识别返回结构无效", 502, true);
    }
    const resp = body as Record<string, unknown>;
    if (resp.Error && typeof resp.Error === "object" && !Array.isArray(resp.Error)) {
      throw mapTencentError(resp.Error as Record<string, unknown>);
    }

    const text = typeof resp.Result === "string" ? resp.Result.trim() : "";
    const durationMs = typeof resp.AudioDuration === "number" && Number.isFinite(resp.AudioDuration)
      ? resp.AudioDuration
      : undefined;
    return {
      text,
      ...(input.language ? { language: input.language } : {}),
      ...(durationMs !== undefined ? { durationSec: Math.round(durationMs) / 1000 } : {}),
      model: `tencent:${this.config.engine}`,
    };
  }
}
