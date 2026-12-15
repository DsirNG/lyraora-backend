import { inspectAnimatedGif } from "@dinqor/worker-runtime/gif";
import type { AgentGeneratedImage, AgentImageEditInput, AgentImageGenerationOptions, AgentImageGenerationPort } from "../interfaces/agent-image-generation-port.js";
import type { AgentImageModelEndpoint } from "../interfaces/agent-image-model-gateway.js";
import { AgentImageProviderError, type AgentImageProviderReason } from "../interfaces/agent-image-provider-error.js";

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_BASE64_LENGTH = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
const MAX_PROVIDER_RESPONSE_BYTES = 30_000_000;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function safeUsage(value: unknown): AgentGeneratedImage["usage"] {
  const usage = record(value);
  const details = record(usage.input_tokens_details ?? usage.prompt_tokens_details);
  const inputTokens = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0);
  const outputTokens = Number(usage.output_tokens ?? usage.completion_tokens ?? 0);
  const cachedTokens = Number(details.cached_tokens ?? 0);
  const valid = (number: number) => Number.isSafeInteger(number) && number >= 0;
  if (!valid(inputTokens) || !valid(outputTokens) || !valid(cachedTokens) || inputTokens + outputTokens === 0) {
    throw new Error("Image model did not return billable token usage");
  }
  return { inputTokens, outputTokens, cachedTokens };
}

function imageData(value: unknown): { bytes: Uint8Array; contentType: string } {
  let encoded: unknown;
  let contentType = "image/png";
  if (typeof value === "string") {
    const dataUrl = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/i.exec(value);
    if (!dataUrl) throw new Error("Image model did not return base64 image data");
    contentType = dataUrl[1].toLowerCase();
    encoded = dataUrl[2];
  } else {
    const root = record(value);
    const data = Array.isArray(root.data) ? record(root.data[0]) : {};
    const format = data.output_format ?? root.output_format;
    if (["png", "jpeg", "webp", "gif"].includes(String(format))) contentType = `image/${format}`;
    const choices = Array.isArray(root.choices) ? record(root.choices[0]) : {};
    const message = record(choices.message);
    if (Array.isArray(message.images)) {
      for (const itemValue of message.images) {
        if (typeof itemValue === "string" && itemValue.startsWith("data:")) return imageData(itemValue);
        const item = record(itemValue);
        const imageUrl = record(item.image_url).url ?? item.url;
        if (typeof imageUrl === "string" && imageUrl.startsWith("data:")) return imageData(imageUrl);
        if (typeof item.b64_json === "string") { encoded = item.b64_json; break; }
      }
    }
    const content = message.content;
    if (typeof encoded !== "string" && Array.isArray(content)) {
      for (const partValue of content) {
        const part = record(partValue);
        const imageUrl = record(part.image_url).url ?? part.url;
        if (typeof imageUrl === "string" && imageUrl.startsWith("data:")) return imageData(imageUrl);
        if (typeof part.b64_json === "string") { encoded = part.b64_json; break; }
        if (typeof part.text === "string") {
          const embedded = /data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/i.exec(part.text);
          if (embedded) return imageData(embedded[0]);
        }
      }
    }
    if (typeof encoded !== "string") encoded = data.b64_json;
    if (typeof encoded !== "string" && typeof content === "string") {
      if (content.startsWith("data:")) return imageData(content);
      const markdownDataUrl = /!\[[^\]]*\]\((data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+)\)/i.exec(content);
      if (markdownDataUrl) return imageData(markdownDataUrl[1]);
      const bareDataUrl = /data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/i.exec(content);
      if (bareDataUrl) return imageData(bareDataUrl[0]);
    }
    if (typeof data.content_type === "string" && data.content_type.startsWith("image/")) {
      contentType = data.content_type.toLowerCase();
    }
  }
  if (typeof encoded !== "string" || encoded.length === 0 || encoded.length > MAX_BASE64_LENGTH
    || !/^[a-z0-9+/]+={0,2}$/i.test(encoded)) throw new Error("Image model returned invalid image data");
  const binary = atob(encoded);
  if (binary.length === 0 || binary.length > MAX_IMAGE_BYTES) throw new Error("Generated image exceeds the 20MB limit");
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  // GPT Image returns bare base64, often without MIME metadata.
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(new TextDecoder().decode(bytes.subarray(0, 6)))) contentType = "image/gif";
  return { bytes, contentType };
}

function decodedImage(value: unknown): { bytes: Uint8Array; contentType: string; usage: AgentGeneratedImage["usage"] } {
  let image: ReturnType<typeof imageData>;
  try {
    image = imageData(value);
    extension(image.contentType);
  } catch { throw new AgentImageProviderError("image"); }
  let usage: AgentGeneratedImage["usage"];
  try { usage = safeUsage(record(value).usage); }
  catch { throw new AgentImageProviderError("usage"); }
  return { bytes: image.bytes, contentType: image.contentType, usage };
}

function extension(contentType: string): string {
  if (contentType === "image/jpeg") return "jpg";
  if (contentType === "image/webp") return "webp";
  if (contentType === "image/gif") return "gif";
  if (contentType === "image/png") return "png";
  throw new Error("Image model returned an unsupported image type");
}

function imageBlob(image: { bytes: Uint8Array; contentType: string }): Blob {
  const copy = new Uint8Array(image.bytes.byteLength);
  copy.set(image.bytes);
  return new Blob([copy.buffer], { type: image.contentType });
}

function encodeBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
  }
  return btoa(chunks.join(""));
}

function classifyProviderErrorTokens(status: number, tokens: string): AgentImageProviderReason | undefined {
  const lower = tokens.toLowerCase();
  if (/content_policy|safety_system|moderation|content_filter|policy_violation/.test(lower)) {
    return "content_policy_violation";
  }
  if (/insufficient_quota|billing_hard_limit|quota_exceeded|insufficient_balance|credit/.test(lower)) {
    return "insufficient_quota";
  }
  if (status === 429 || /rate_limit|too_many_requests/.test(lower)) {
    return "rate_limit_exceeded";
  }
  if (status === 401 || status === 403 || /invalid_api_key|unauthorized|permission|forbidden/.test(lower)) {
    return "authentication_failed";
  }
  if (/model_not_found|model_not_supported|does_not_exist/.test(lower)) {
    return "model_not_found";
  }
  if (/invalid_image|image_too_large|unsupported_image/.test(lower)) {
    return "invalid_image";
  }
  if (status === 413) return "payload_too_large";
  if (status === 504 || status === 524 || /timeout|timed_out/.test(lower)) return "upstream_timeout";
  if (status === 400 || status === 422 || /invalid_request|unsupported_parameter|missing_required/.test(lower)) {
    return "invalid_request";
  }
  if (status >= 500) return "upstream_unavailable";
  return undefined;
}

async function classifyProviderHttpFailure(response: Response): Promise<AgentImageProviderReason | undefined> {
  let snippet = "";
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < 4_096) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        const slice = value.byteLength > 4_096 - total ? value.subarray(0, 4_096 - total) : value;
        chunks.push(slice);
        total += slice.byteLength;
        if (total >= 4_096) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
    } catch {
      // Fall back to HTTP status classification if the error body stream aborts.
    } finally {
      reader.releaseLock();
    }
    if (total > 0) {
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
      snippet = new TextDecoder().decode(merged);
    }
  }
  let tokens = "";
  if (snippet) {
    try {
      const parsed = record(JSON.parse(snippet));
      const errObj = record(parsed.error);
      tokens = [errObj.code, errObj.type, parsed.code, parsed.type]
        .filter((v): v is string => typeof v === "string")
        .join(" ");
    } catch {
      tokens = "";
    }
  }
  return classifyProviderErrorTokens(response.status, tokens);
}

async function readProviderJson(response: Response): Promise<unknown> {
  const declared = response.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > MAX_PROVIDER_RESPONSE_BYTES)) {
    throw new Error("Image provider response is too large");
  }
  if (!response.body) throw new Error("Image provider returned an empty response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_PROVIDER_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("Image provider response is too large");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
}

/** Calls the configured OpenAI-compatible image endpoint and accepts bounded inline image bytes. */
export class OpenAiAgentImageMapper implements AgentImageGenerationPort {
  // Workers requires the global receiver when fetch is stored on an instance.
  constructor(private readonly fetcher: typeof fetch = fetch.bind(globalThis)) {}

  async generate(endpoint: AgentImageModelEndpoint, prompt: string, options?: AgentImageGenerationOptions): Promise<AgentGeneratedImage> {
    const gif = options?.outputFormat === "gif";
    const referenceImages = options?.referenceImages ?? [];
    const frameCount = options?.frameCount ?? 9;
    const frameDurationMs = options?.frameDurationMs ?? 200;
    if (gif && (referenceImages.length > 0 || endpoint.apiStyle !== "IMAGES_GENERATIONS" || !Number.isInteger(frameCount) || frameCount < 2 || frameCount > 16
      || !Number.isInteger(frameDurationMs) || frameDurationMs < 20 || frameDurationMs > 2000)) {
      throw new AgentImageProviderError("request");
    }
    if (referenceImages.length > 0 && endpoint.apiStyle === "IMAGES_GENERATIONS") {
      return this.edit(endpoint, {
        image: referenceImages[0]!,
        ...(referenceImages.length > 1 ? { referenceImages: referenceImages.slice(1) } : {}),
        prompt,
        ...(options?.size ? { size: options.size } : {}),
      });
    }
    if (referenceImages.length > 0 && endpoint.apiStyle !== "CHAT_COMPLETIONS") {
      throw new AgentImageProviderError("request");
    }
    const path = endpoint.apiStyle === "IMAGES_GENERATIONS" ? "/images/generations" : "/chat/completions";
    const chatUserContent = referenceImages.length > 0
      ? [
          ...referenceImages.map((ref) => ({
            type: "image_url",
            image_url: { url: `data:${ref.contentType};base64,${encodeBase64(ref.bytes)}` },
          })),
          { type: "text", text: prompt },
        ]
      : prompt;
    const payload = endpoint.apiStyle === "IMAGES_GENERATIONS"
      ? { model: endpoint.model, prompt, size: options?.size ?? (gif ? "auto" : "1024x1024"), n: 1,
        ...(gif ? { output_format: "gif", frame_count: frameCount, frame_duration_ms: frameDurationMs }
          : /^gpt-image-/i.test(endpoint.model) ? {} : { response_format: "b64_json" }) }
      : endpoint.apiStyle === "CHAT_COMPLETIONS"
        ? { model: endpoint.model, messages: [{ role: "user", content: chatUserContent }], modalities: ["image"], size: options?.size ?? "1024x1024", n: 1 }
        : { model: endpoint.model, prompt, size: options?.size ?? "1024x1024", n: 1 };
    let response: Response;
    try {
      response = await this.fetcher(endpoint.baseUrl.replace(/\/+$/, "") + path, {
        method: "POST", headers: { authorization: `Bearer ${endpoint.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(payload), redirect: "manual",
      });
    } catch (error) {
      const timeout = error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name);
      throw new AgentImageProviderError("request", undefined, timeout ? "timeout" : "connection");
    }
    if (!response.ok) {
      const reason = await classifyProviderHttpFailure(response);
      throw new AgentImageProviderError("http", response.status, undefined, reason);
    }
    let value: unknown;
    try { value = await readProviderJson(response); }
    catch { throw new AgentImageProviderError("response", response.status); }
    const parsed = decodedImage(value);
    let animation: AgentGeneratedImage["animation"];
    if (gif) {
      try {
        animation = inspectAnimatedGif(parsed.bytes);
        if (parsed.contentType !== "image/gif") throw new Error("Expected GIF");
      } catch { throw new AgentImageProviderError("image"); }
    }
    const root = record(value);
    const usage = parsed.usage;
    const size = typeof record(Array.isArray(root.data) ? root.data[0] : null).size === "string"
      ? record(Array.isArray(root.data) ? root.data[0] : null).size as string : animation ? `${animation.width}x${animation.height}` : "1024x1024";
    return {
      bytes: parsed.bytes, contentType: parsed.contentType, extension: extension(parsed.contentType),
      model: endpoint.model, size, usage, ...(animation ? { animation } : {}),
    };
  }

  async edit(endpoint: AgentImageModelEndpoint, input: AgentImageEditInput): Promise<AgentGeneratedImage> {
    // Only the images API exposes an edit route; chat-style endpoints have no equivalent.
    if (endpoint.apiStyle !== "IMAGES_GENERATIONS" || !input.prompt.trim()) throw new AgentImageProviderError("request");
    const form = new FormData();
    form.append("model", endpoint.model);
    const extraRefs = input.referenceImages ?? [];
    if (extraRefs.length === 0) {
      form.append("image", imageBlob(input.image), `source.${extension(input.image.contentType)}`);
    } else {
      const allImages = [input.image, ...extraRefs];
      for (const [idx, item] of allImages.entries()) {
        const label = idx === 0 ? "source" : `reference-${idx}`;
        form.append("image[]", imageBlob(item), `${label}.${extension(item.contentType)}`);
      }
    }
    if (input.mask) form.append("mask", imageBlob(input.mask), `mask.${extension(input.mask.contentType)}`);
    form.append("prompt", input.prompt);
    form.append("n", "1");
    if (input.size) form.append("size", input.size);

    let response: Response;
    try {
      response = await this.fetcher(endpoint.baseUrl.replace(/\/+$/, "") + "/images/edits", {
        method: "POST", headers: { authorization: `Bearer ${endpoint.apiKey}` },
        body: form, redirect: "manual",
      });
    } catch (error) {
      const timeout = error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name);
      throw new AgentImageProviderError("request", undefined, timeout ? "timeout" : "connection");
    }
    if (!response.ok) {
      const reason = await classifyProviderHttpFailure(response);
      throw new AgentImageProviderError("http", response.status, undefined, reason);
    }
    let value: unknown;
    try { value = await readProviderJson(response); }
    catch { throw new AgentImageProviderError("response", response.status); }
    const parsed = decodedImage(value);
    const root = record(value);
    const data = record(Array.isArray(root.data) ? root.data[0] : null);
    return {
      bytes: parsed.bytes, contentType: parsed.contentType, extension: extension(parsed.contentType),
      model: typeof data.model === "string" ? data.model : endpoint.model,
      size: typeof data.size === "string" ? data.size : input.size ?? "",
      usage: parsed.usage,
    };
  }
}
