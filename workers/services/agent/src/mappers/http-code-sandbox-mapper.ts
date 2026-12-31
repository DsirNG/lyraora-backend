import type {
  AgentCodeSandboxPort,
  CodeSandboxExecutionResult,
  CodeSandboxInfo,
  CodeSandboxInputFile,
  CodeSandboxInspectImage,
  CodeSandboxOutputFile,
} from "../interfaces/agent-code-sandbox.js";

const MAX_RESPONSE_BYTES = 36 * 1024 * 1024;
const MAX_SINGLE_OUTPUT_BYTES = 20 * 1024 * 1024;
const MAX_INSPECT_IMAGE_BYTES = 1024 * 1024;
const ALLOWED_INSPECT_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

export class AgentCodeSandboxError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 502,
    readonly retryable = true,
  ) {
    super(message);
    this.name = "AgentCodeSandboxError";
  }
}

const alphabet = new TextEncoder().encode("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");
const ascii = new TextDecoder();
function encodeBase64(bytes: Uint8Array): string {
  const native = bytes as Uint8Array & { toBase64?(): string };
  if (native.toBase64) return native.toBase64();
  // Avoid spreading tens of millions of bytes onto the JS stack on older isolates.
  const out = new Uint8Array(4 * Math.ceil(bytes.length / 3));
  for (let i = 0, j = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i+1] << 8) | bytes[i+2];
    out[j++] = alphabet[n >>> 18];
    out[j++] = alphabet[(n >>> 12) & 63];
    out[j++] = alphabet[(n >>> 6) & 63];
    out[j++] = alphabet[n & 63];
  }
  if (bytes.length % 3) out[out.length-1] = 61;
  if (bytes.length % 3 === 1) out[out.length-2] = 61;
  return ascii.decode(out);
}

// Stream JSON without retaining every encoded image plus a second JSON copy.
function executionBody(code: string, inputs: CodeSandboxInputFile[], timeoutSec: number, progress?: (stage: string, bytes: number) => Promise<void>) {
  function* parts() {
    yield `{"code":${JSON.stringify(code)},"timeoutSec":${timeoutSec},"inputs":[`;
    for (const [index, file] of inputs.entries()) {
      if (file.transfer) {
        yield (index ? "," : "") + JSON.stringify({name:file.name, transfer:file.transfer});
        continue;
      }
      yield `${index ? "," : ""}{"name":${JSON.stringify(file.name)},"contentBase64":"`;
      const stride = 3 * 32768; // Only the final chunk may contain padding.
      for (let i = 0; i < file.bytes.length; i += stride) {
        yield encodeBase64(file.bytes.subarray(i, i + stride));
      }
      yield '"}';
    }
    yield "]}";
  }
  const chunks = parts();
  const encoder = new TextEncoder();
  let sent = 0, last = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = chunks.next();
      if (next.done) controller.close();
      else {
        const chunk = encoder.encode(next.value);
        sent += chunk.length;
        if (sent - last >= 4 * 1024 * 1024) {
          await progress?.("sandbox_upload", sent);
          last = sent;
        }
        controller.enqueue(chunk);
      }
    },
    cancel() { chunks.return(undefined); },
  });
}

function decodeBase64(encoded: string, maxBytes: number): Uint8Array {
  let binary: string;
  try {
    const native = Uint8Array as typeof Uint8Array & { fromBase64?(s:string): Uint8Array };
    if (native.fromBase64) {
      const bytes = native.fromBase64(encoded);
      if (bytes.length > maxBytes) throw new AgentCodeSandboxError("SANDBOX_OUTPUT_TOO_LARGE", "代码沙箱输入或输出超出限制", 413, false);
      return bytes;
    }
    binary = atob(encoded);
  } catch (error) {
    if (error instanceof AgentCodeSandboxError) throw error;
    throw new AgentCodeSandboxError("SANDBOX_INVALID_OUTPUT", "代码沙箱返回结果无效", 502, false);
  }
  if (binary.length > maxBytes) {
    throw new AgentCodeSandboxError("SANDBOX_OUTPUT_TOO_LARGE", "代码沙箱输入或输出超出限制", 413, false);
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

// Keep large Base64 values out of JSON.parse: a Chinese filename can otherwise
// widen an entire ZIP response to UTF-16 before the binary is even decoded.
async function readExecution(response: Response, progress?: (stage: string, bytes: number) => Promise<void>) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const blobs = new Map<string, Uint8Array[]>();
  let metadata = "", carry = "", total = 0, last = 0, reported = Date.now();
  let parts: Uint8Array[] | undefined, size = 0;
  const tooLarge = () => new AgentCodeSandboxError("SANDBOX_OUTPUT_TOO_LARGE", "沙箱输出过大，请分批导出，每个文件不超过20 MiB。", 413, false);
  const invalid = () => new AgentCodeSandboxError("SANDBOX_INVALID_RESPONSE", "代码沙箱返回结果无效", 502, true);
  const append = (text: string) => {
    if (metadata.length + text.length > 2 * 1024 * 1024) throw tooLarge();
    metadata += text;
  };
  try {
    if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) throw tooLarge();
    await progress?.("sandbox_response", 0);
    while (true) {
      const { done, value } = await reader.read();
      total += value?.byteLength ?? 0;
      if (total > MAX_RESPONSE_BYTES) throw tooLarge();
      if (total - last >= 4 * 1024 * 1024 || (total > last && Date.now() - reported >= 10000)) {
        await progress?.("sandbox_download", total);
        last = total; reported = Date.now();
      }
      for (let offset = 0; offset < (value?.length ?? 1); offset += 65536) {
        carry += decoder.decode(value?.subarray(offset, offset + 65536), { stream: !done });
        while (carry) {
          if (!parts) {
            const match = /"contentBase64"\s{0,16}:\s{0,16}"/.exec(carry);
            if (!match) {
              const end = done ? carry.length : Math.max(0, carry.length - 64);
              append(carry.slice(0, end)); carry = carry.slice(end); break;
            }
            const key = crypto.randomUUID();
            append(carry.slice(0, match.index + match[0].length) + key);
            carry = carry.slice(match.index + match[0].length);
            parts = []; size = 0; blobs.set(key, parts);
            if (blobs.size > 32) throw tooLarge();
          }
          const quote = carry.indexOf('"');
          const end = quote < 0 ? Math.max(0, Math.floor((carry.length - 4) / 4) * 4) : quote;
          if (quote < 0 && end < 32768) break;
          const encoded = carry.slice(0, end);
          if (quote < 0 && encoded.includes('=')) throw invalid();
          const bytes = decodeBase64(encoded, MAX_SINGLE_OUTPUT_BYTES);
          size += bytes.length;
          if (size > MAX_SINGLE_OUTPUT_BYTES) throw tooLarge();
          parts.push(bytes);
          carry = carry.slice(end);
          if (quote >= 0) { append('"'); carry = carry.slice(1); parts = undefined; }
        }
      }
      if (done) break;
    }
    if (parts || carry) throw invalid();
    const parsed: unknown = JSON.parse(metadata);
    const fileBytes = (key: string, limit: number) => {
      const chunks = blobs.get(key);
      if (!chunks) throw invalid();
      const length = chunks.reduce((n, chunk) => n + chunk.length, 0);
      if (length > limit) throw tooLarge();
      const bytes = new Uint8Array(length);
      let pos = 0;
      for (const chunk of chunks) { bytes.set(chunk, pos); pos += chunk.length; }
      blobs.delete(key);
      return bytes;
    };
    return { parsed, fileBytes };
  } catch (error) {
    void reader.cancel().catch(() => {});
    if (error instanceof AgentCodeSandboxError) throw error;
    throw invalid();
  } finally { reader.releaseLock(); }
}

/** Sends only owner-checked attachment bytes to the isolated Python sandbox over HTTPS. */
export class HttpCodeSandboxMapper implements AgentCodeSandboxPort {
  constructor(
    private readonly endpoint?: string,
    private readonly token?: string,
    private readonly transport: typeof fetch = fetch.bind(globalThis),
  ) {}

  get configured(): boolean {
    return Boolean(this.endpoint?.trim() && this.token?.trim());
  }

  async info(signal?: AbortSignal): Promise<CodeSandboxInfo> {
    const response = await this.request("/v1/sandbox/info", undefined, signal, 10_000);
    const raw = await this.readBounded(response, 16_384);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new AgentCodeSandboxError("SANDBOX_INVALID_INFO", "代码沙箱返回结果无效", 502, true);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AgentCodeSandboxError("SANDBOX_INVALID_INFO", "代码沙箱返回结果无效", 502, true);
    }
    const data = parsed as Record<string, unknown>;
    if (
      data.status !== "ok"
      || typeof data.python !== "string"
      || !Array.isArray(data.packages)
    ) {
      throw new AgentCodeSandboxError("SANDBOX_INVALID_INFO", "代码沙箱返回结果无效", 502, true);
    }
    const fonts = data.fonts && typeof data.fonts === "object" && !Array.isArray(data.fonts)
      ? (data.fonts as Record<string, unknown>)
      : {};
    return {
      status: "ok",
      python: data.python.slice(0, 40),
      isolation: typeof data.isolation === "string" ? data.isolation.slice(0, 40) : "unknown",
      packages: data.packages.filter((item): item is string => typeof item === "string").slice(0, 30),
      fonts: {
        serif: Boolean(fonts.serif),
        sans: Boolean(fonts.sans),
      },
    };
  }

  async execute(
    input: Parameters<AgentCodeSandboxPort["execute"]>[0],
    signal?: AbortSignal,
  ): Promise<CodeSandboxExecutionResult> {
    const timeoutSec = typeof input.timeoutSec === "number" && Number.isFinite(input.timeoutSec)
      ? Math.min(60, Math.max(1, input.timeoutSec))
      : 25;
    const body = executionBody(input.code, input.inputs ?? [], timeoutSec, input.progress);
    const response = await this.request("/v1/sandbox/execute", body, signal, 15 * 60_000, input.resultKey, false, input.transferOwner, input.workspaceKey);
    return this.parseExecution(response, input.progress);
  }

  async readResult(resultKey:string, signal?:AbortSignal, progress?:(stage:string,bytes:number)=>Promise<void>, transferOwner?:number) {
    // No code in the body: older deployments must reject this instead of executing anything.
    const response = await this.request("/v1/sandbox/execute", new Response("{}").body!, signal, 120_000, resultKey, true, transferOwner);
    if (response.headers.get("x-sandbox-result-key") !== resultKey) {
      await response.body?.cancel();
      throw new AgentCodeSandboxError("SANDBOX_INVALID_RESPONSE", "代码沙箱返回结果无效", 502, false);
    }
    return this.parseExecution(response,progress);
  }

  private async parseExecution(response:Response, progress?:(stage:string,bytes:number)=>Promise<void>): Promise<CodeSandboxExecutionResult> {
    const { parsed, fileBytes } = await readExecution(response, progress);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AgentCodeSandboxError("SANDBOX_INVALID_RESPONSE", "代码沙箱返回结果无效", 502, true);
    }
    const data = parsed as Record<string, unknown>;
    if (typeof data.exitCode !== "number" || typeof data.stdout !== "string" || typeof data.stderr !== "string") {
      throw new AgentCodeSandboxError("SANDBOX_INVALID_RESPONSE", "代码沙箱返回结果无效", 502, true);
    }

    const inspectImages: CodeSandboxInspectImage[] = [];
    if (Array.isArray(data.inspectImages)) {
      for (const rawImg of data.inspectImages.slice(0, 4)) {
        if (!rawImg || typeof rawImg !== "object" || Array.isArray(rawImg)) continue;
        const img = rawImg as Record<string, unknown>;
        const contentType = typeof img.contentType === "string" ? img.contentType.toLowerCase().trim() : "";
        const contentBase64 = typeof img.contentBase64 === "string" ? img.contentBase64.trim() : "";
        if (!ALLOWED_INSPECT_TYPES.has(contentType) || !contentBase64) continue;
        const decoded = fileBytes(contentBase64, MAX_INSPECT_IMAGE_BYTES);
        if (decoded.byteLength === 0) continue;
        inspectImages.push({
          name: typeof img.name === "string" && img.name.trim() ? img.name.trim().slice(0, 120) : "inspect.png",
          contentType,
          size: decoded.byteLength,
          ...(typeof img.width === "number" && Number.isFinite(img.width) ? { width: img.width } : {}),
          ...(typeof img.height === "number" && Number.isFinite(img.height) ? { height: img.height } : {}),
          dataUrl: `data:${contentType};base64,${encodeBase64(decoded)}`,
        });
      }
    }

    const outputFiles: CodeSandboxOutputFile[] = [];
    if (Array.isArray(data.outputFiles)) {
      for (const rawFile of data.outputFiles.slice(0, 8)) {
        if (!rawFile || typeof rawFile !== "object" || Array.isArray(rawFile)) continue;
        const file = rawFile as Record<string, unknown>;
        const name = typeof file.name === "string" ? file.name.trim().slice(0, 120) : "";
        const contentType = typeof file.contentType === "string" && file.contentType.trim()
          ? file.contentType.trim().slice(0, 120)
          : "application/octet-stream";
        const contentBase64 = typeof file.contentBase64 === "string" ? file.contentBase64.trim() : "";
        if (file.transfer !== undefined) {
          const receipt = file.transfer as import('../interfaces/agent-code-sandbox.js').TransferReceipt;
          if (!receipt || !/\.zip$/i.test(name) || contentBase64 || typeof receipt.id !== 'string' || typeof receipt.sha256 !== 'string'
              || !/^[a-f0-9]{64}$/.test(receipt.id) || !/^[a-f0-9]{64}$/.test(receipt.sha256)
              || !Number.isSafeInteger(receipt.size) || receipt.size !== file.size || receipt.size < 1 || receipt.size > MAX_SINGLE_OUTPUT_BYTES
              || outputFiles.length !== data.outputFiles.indexOf(rawFile)) {
            throw new AgentCodeSandboxError("SANDBOX_INVALID_RESPONSE", "代码沙箱返回结果无效", 502, false);
          }
          outputFiles.push({name, contentType:"application/zip", size:receipt.size, transfer:receipt});
          continue;
        }
        if (!name || !contentBase64) continue;
        const bytes = fileBytes(contentBase64, MAX_SINGLE_OUTPUT_BYTES);
        if (bytes.byteLength === 0) continue;
        outputFiles.push({
          name,
          contentType,
          size: bytes.byteLength,
          bytes,
        });
      }
    }

    return {
      exitCode: data.exitCode,
      timedOut: Boolean(data.timedOut),
      durationMs: typeof data.durationMs === "number" && Number.isFinite(data.durationMs) ? Math.max(0, data.durationMs) : 0,
      mountedInputs: Array.isArray(data.mountedInputs)
        ? data.mountedInputs.filter((item): item is string => typeof item === "string").slice(0, 10)
        : [],
      stdout: data.stdout.slice(0, 32_000),
      stderr: data.stderr.slice(0, 32_000),
      inspectImages,
      outputFiles,
    };
  }

  private async request(
    path: string,
    body: ReadableStream<Uint8Array> | undefined,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    resultKey?: string,
    readResult = false,
    transferOwner?:number,
    workspaceKey?: string,
  ): Promise<Response> {
    signal?.throwIfAborted();
    if (!this.endpoint || !this.token) {
      throw new AgentCodeSandboxError("SANDBOX_UNCONFIGURED", "代码沙箱服务尚未配置", 503, false);
    }
    let url: URL;
    try {
      url = new URL(this.endpoint);
      const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1";
      if ((url.protocol !== "https:" && !isLocal) || url.username || url.password || url.search || url.hash
        || (url.pathname !== "/" && url.pathname !== "")) {
        throw new Error("Invalid endpoint");
      }
      url.pathname = path;
    } catch {
      throw new AgentCodeSandboxError("SANDBOX_UNCONFIGURED", "代码沙箱服务尚未配置", 503, false);
    }

    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await this.transport(url, {
        method: body === undefined ? "GET" : "POST",
        redirect: "manual",
        signal: requestSignal,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(transferOwner && resultKey ? {"x-sandbox-transfer-owner":String(transferOwner)} : {}),
          ...(resultKey ? {"x-sandbox-result-key":resultKey} : {}),
          ...(workspaceKey ? {"x-sandbox-workspace":workspaceKey} : {}),
          ...(readResult ? {"x-sandbox-result-mode":"read"} : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body,
      });
    } catch (error) {
      signal?.throwIfAborted();
      console.error("agent.code-sandbox.request-failed", {
        path,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      throw new AgentCodeSandboxError("SANDBOX_UNAVAILABLE", "代码沙箱暂不可用，请稍后重试", 503, true);
    }

    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 507) {
        throw new AgentCodeSandboxError("SANDBOX_STORAGE_FULL", "代码沙箱临时空间不足，本次执行已停止", 507, false);
      }
      if (response.status === 429) {
        throw new AgentCodeSandboxError("SANDBOX_BUSY", "代码沙箱服务繁忙，请稍后重试", 429, true);
      }
      if (response.status === 413 || response.status === 422 || response.status === 400) {
        throw new AgentCodeSandboxError("SANDBOX_INVALID_INPUT", "代码沙箱输入或输出超出限制", response.status === 413 ? 413 : 422, false);
      }
      throw new AgentCodeSandboxError("SANDBOX_UNAVAILABLE", "代码沙箱暂不可用，请稍后重试", 503, true);
    }
    return response;
  }

  private async readBounded(response: Response, limit: number): Promise<string> {
    if (Number(response.headers.get("content-length")) > limit) {
      await response.body?.cancel().catch(() => {});
      throw new AgentCodeSandboxError("SANDBOX_OUTPUT_TOO_LARGE", "代码沙箱输入或输出超出限制", 413, false);
    }
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > limit) {
          await reader.cancel().catch(() => {});
          throw new AgentCodeSandboxError("SANDBOX_OUTPUT_TOO_LARGE", "代码沙箱输入或输出超出限制", 413, false);
        }
        text += decoder.decode(value, { stream: true });
      }
    } catch (error) {
      if (error instanceof AgentCodeSandboxError) throw error;
      throw new AgentCodeSandboxError("SANDBOX_UNAVAILABLE", "代码沙箱暂不可用，请稍后重试", 503, true);
    } finally {
      reader.releaseLock();
    }
    return text + decoder.decode();
  }
}
