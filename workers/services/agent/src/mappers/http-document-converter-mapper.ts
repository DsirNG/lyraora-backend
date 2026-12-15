import type { AgentAudioProcessorPort, MusicTranscriptionResult } from "../interfaces/agent-audio.js";
import type { AgentDocumentService } from "../interfaces/agent-document-converter.js";
import { AgentAttachmentError } from "../services/agent-attachment-service.js";
import { AgentAudioError } from "../services/agent-audio-service.js";

const MAX_PDF_BYTES = 20 * 1024 * 1024;
const MAX_MP3_BYTES = 16 * 1024 * 1024;
const MAX_MUSIC_JSON_BYTES = 2 * 1024 * 1024;

/** Sends only owner-checked bytes to the isolated converter; no storage URLs or browser headers. */
export class HttpDocumentConverterMapper implements AgentDocumentService, AgentAudioProcessorPort {
  constructor(private readonly endpoint?: string, private readonly token?: string,
    private readonly transport: typeof fetch = fetch.bind(globalThis)) {}

  async convert(bytes: Uint8Array, format: "doc" | "docx"): Promise<Uint8Array> {
    const body = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(body).set(bytes);
    return this.binary("/v1/convert", body, "pdf", { "x-document-format": format });
  }

  generate(content: string, format: "docx" | "pdf", title = "", signal?: AbortSignal) {
    return this.binary("/v1/generate", JSON.stringify({ content, format, title }), format, { "content-type": "application/json" }, signal);
  }

  async transcodeToMp3(
    bytes: Uint8Array,
    format: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; durationMs: number }> {
    const body = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(body).set(bytes);
    let response: Response;
    try {
      response = await this.request("/v1/audio/transcode", body, {
        "x-audio-format": format.toLowerCase().replace(/^\./, ""),
      }, signal);
    } catch (error) {
      throw this.mapAudioError(error, "音频转码服务尚未配置或暂不可用");
    }
    if (response.headers.get("content-type")?.split(";")[0].trim() !== "audio/mpeg") {
      await response.body?.cancel().catch(() => {});
      throw new AgentAudioError("AUDIO_PROCESSOR_INVALID", "音频转码返回格式无效", 502, true);
    }
    const durationMs = Math.max(0, Number(response.headers.get("x-audio-duration-ms")) || 0);
    const mp3 = await this.read(response, MAX_MP3_BYTES);
    return { bytes: mp3, durationMs };
  }

  async transcribeMusic(
    bytes: Uint8Array,
    options: { format: string; instrument?: string; startSec?: number; maxDurationSec?: number; title?: string },
    signal?: AbortSignal,
  ): Promise<MusicTranscriptionResult> {
    const body = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(body).set(bytes);
    const headers: Record<string, string> = {
      "x-audio-format": options.format.toLowerCase().replace(/^\./, ""),
      "x-instrument": (options.instrument ?? "violin").toLowerCase(),
    };
    if (typeof options.startSec === "number" && Number.isFinite(options.startSec) && options.startSec >= 0) {
      headers["x-start-sec"] = String(options.startSec);
    }
    if (typeof options.maxDurationSec === "number" && Number.isFinite(options.maxDurationSec) && options.maxDurationSec > 0) {
      headers["x-max-duration-sec"] = String(options.maxDurationSec);
    }
    if (options.title) {
      headers["x-audio-title"] = encodeURIComponent(options.title.slice(0, 80));
    }
    let response: Response;
    try {
      response = await this.request("/v1/audio/transcribe-music", body, headers, signal);
    } catch (error) {
      throw this.mapAudioError(error, "音乐扒谱服务尚未配置或暂不可用");
    }
    const raw = await this.read(response, MAX_MUSIC_JSON_BYTES);
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      throw new AgentAudioError("MUSIC_TRANSCRIBE_INVALID", "音乐扒谱返回数据格式无效", 502, true);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AgentAudioError("MUSIC_TRANSCRIBE_INVALID", "音乐扒谱返回结构无效", 502, true);
    }
    const data = parsed as Record<string, unknown>;
    if (typeof data.abcNotation !== "string" || typeof data.musicXml !== "string" || !Array.isArray(data.notes)) {
      throw new AgentAudioError("MUSIC_TRANSCRIBE_INVALID", "音乐扒谱结果缺少乐谱字段", 502, true);
    }
    return data as unknown as MusicTranscriptionResult;
  }

  private mapAudioError(error: unknown, fallbackMessage: string): AgentAudioError {
    if (error instanceof AgentAudioError) return error;
    if (error instanceof AgentAttachmentError) {
      if (error.status === 422) {
        return new AgentAudioError("AUDIO_UNREADABLE", "该音频无法解码或未检测到清晰旋律音高", 422, false);
      }
      if (error.status === 429) {
        return new AgentAudioError("AUDIO_PROCESSOR_BUSY", "音频处理服务繁忙，请稍后重试", 429, true);
      }
      return new AgentAudioError("AUDIO_PROCESSOR_UNAVAILABLE", fallbackMessage, error.status, error.status >= 500);
    }
    return new AgentAudioError("AUDIO_PROCESSOR_UNAVAILABLE", fallbackMessage, 503, true);
  }

  async info() {
    const response = await this.request("/v1/info", undefined, {});
    const text = await this.read(response, 4096);
    try {
      const value = JSON.parse(new TextDecoder().decode(text));
      if (value.status !== "ok" || typeof value.version !== "string" || value.version.length > 160
        || !Array.isArray(value.capabilities) || value.capabilities.length > 10
        || value.capabilities.some((v: unknown) => typeof v !== "string")) throw new Error();
      return value as { status: string; version: string; capabilities: string[] };
    } catch { throw new AgentAttachmentError("文档转换结果无效", 502); }
  }

  private async request(path: string, body: BodyInit | undefined, headers: Record<string, string>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!this.endpoint || !this.token) throw new AgentAttachmentError("文档转换服务尚未配置", 503);
    let url: URL;
    try {
      url = new URL(this.endpoint);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash
        || (url.pathname !== "/" && url.pathname !== "")) throw new Error();
      url.pathname = path;
    } catch { throw new AgentAttachmentError("文档转换服务尚未配置", 503); }
    let response: Response;
    try {
      response = await this.transport(url, { method: body === undefined ? "GET" : "POST", redirect: "manual", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000),
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/octet-stream", ...headers }, body });
    } catch (error) {
      console.error("agent.document.converter-request-failed", { path,
        errorName: error instanceof Error ? error.name : "UnknownError", cancelled: signal?.aborted ?? false });
      throw new AgentAttachmentError("文档转换暂不可用，请稍后重试", 503);
    }
    if (!response.ok || !response.body) {
      console.error("agent.document.converter-rejected", { path, status: response.status });
      await response.body?.cancel().catch(() => {});
      throw new AgentAttachmentError(response.status === 422 ? "该文档无法转换，请下载原文件查看" : "文档转换暂不可用，请稍后重试",
        response.status === 422 ? 422 : response.status === 429 ? 429 : 503);
    }
    return response;
  }

  private async binary(path: string, body: BodyInit, format: "docx" | "pdf", headers: Record<string, string>, signal?: AbortSignal) {
    const response = await this.request(path, body, headers, signal);
    const type = format === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    if (response.headers.get("content-type")?.split(";")[0] !== type) {
      await response.body?.cancel(); throw new AgentAttachmentError("文档转换结果无效", 502);
    }
    const bytes = await this.read(response, MAX_PDF_BYTES);
    if (format === "pdf" ? new TextDecoder().decode(bytes.subarray(0, 5)) !== "%PDF-" : bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
      throw new AgentAttachmentError("文档转换结果无效", 502);
    }
    return bytes;
  }

  private async read(response: Response, limit: number) {
    if (Number(response.headers.get("content-length")) > limit) {
      await response.body?.cancel(); throw new AgentAttachmentError("文档预览文件过大", 413);
    }
    const reader = response.body!.getReader(), chunks: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        length += value.byteLength;
        if (length > limit) { await reader.cancel(); throw new AgentAttachmentError("文档预览文件过大", 413); }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof AgentAttachmentError) throw error;
      throw new AgentAttachmentError("文档转换暂不可用，请稍后重试", 503);
    } finally { reader.releaseLock(); }
    const pdf = new Uint8Array(length); let offset = 0;
    for (const chunk of chunks) { pdf.set(chunk, offset); offset += chunk.byteLength; }
    return pdf;
  }
}
