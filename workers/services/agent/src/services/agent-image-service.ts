import type { AgentBillingPort } from "../interfaces/agent-billing-port.js";
import type { AgentImageGenerationPort } from "../interfaces/agent-image-generation-port.js";
import type { AgentImageAsset, AgentImageMediaPort } from "../interfaces/agent-image-media-port.js";
import type { AgentImageModelGateway } from "../interfaces/agent-image-model-gateway.js";
import { AgentImageProviderError } from "../interfaces/agent-image-provider-error.js";
import type { AgentImagePreview } from "../interfaces/agent-image-preview.js";
import type { AgentImageGenerationOptions, AgentGeneratedImage } from "../interfaces/agent-image-generation-port.js";
import { inspectAnimatedGif } from "@dinqor/worker-runtime/gif";

const IMAGE_STYLE = "生成一张完整、清晰、符合用户指定主题与用途的图片，遵循指定风格、构图和画幅，不添加水印；如包含文字，按提示词准确呈现。用户要求：";
export const MAX_IMAGE_BATCH_COUNT = 10;
const MAX_EDIT_SOURCE_BYTES = 20 * 1024 * 1024;
const MAX_REFERENCE_TOTAL_BYTES = 24 * 1024 * 1024;

function parseReferenceAssetIds(raw: unknown, maxItems: number, tooManyError: string): number[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new AgentImageError(400, "参考图参数无效，请提供 1 到 4 个有效的素材编号");
  }
  if (raw.length > maxItems) {
    throw new AgentImageError(400, tooManyError);
  }
  const deduped: number[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 1) {
      throw new AgentImageError(400, "参考图参数无效，请提供 1 到 4 个有效的素材编号");
    }
    if (!seen.has(item)) {
      seen.add(item);
      deduped.push(item);
    }
  }
  return deduped;
}

const ASPECT_RATIO_SIZES: Record<string, string> = {
  "1:1": "1024x1024",
  "9:16": "864x1536",
  "16:9": "1536x864",
  "4:5": "1024x1280",
  "3:4": "768x1024",
  "3:2": "1536x1024",
  "2:3": "1024x1536",
};

export function imageBatchCount(input: unknown, maxCount = MAX_IMAGE_BATCH_COUNT): number {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new AgentImageError(400, "图片生成参数无效");
  const count = (input as Record<string, unknown>).count ?? 1;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > maxCount) {
    throw new AgentImageError(400, `图片数量须为 1 到 ${maxCount} 张`);
  }
  return count;
}

export function imageBatchItemArgs(input: unknown, index: number, count: number): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new AgentImageError(400, "图片生成参数无效");
  const value = input as Record<string, unknown>;
  const args = { ...value };
  delete args.count;
  if (count > 1) {
    const prompt = typeof value.prompt === "string" ? value.prompt.trim() : "";
    const variation = `\n\n这是 ${count} 个独立设计方案中的第 ${index + 1} 个。保持主题与品牌要求一致，但让视觉构思明显不同；只生成一个完整画面，不要拼版或展示多款缩略图。 Create variation ${index + 1} of ${count}: keep the same subject and brand requirements while changing the visual concept clearly. Generate one standalone image, not a collage or contact sheet.`;
    args.prompt = prompt.slice(0, 2_000 - variation.length) + variation;
    const title = typeof value.title === "string" ? value.title.trim() : "AI 生成图片";
    args.title = `${title} ${index + 1}`.slice(0, 120);
  }
  return args;
}

export class AgentImageError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: Record<string, unknown>,
  ) { super(message); }
}

export class AgentImageService {
  readonly maxBatchCount: number;

  constructor(
    private readonly gateway: AgentImageModelGateway,
    private readonly generator: AgentImageGenerationPort,
    private readonly media: AgentImageMediaPort,
    private readonly billing: AgentBillingPort,
    maxBatchCount?: string,
  ) {
    const configuredLimit = maxBatchCount === undefined ? MAX_IMAGE_BATCH_COUNT : Number(maxBatchCount);
    this.maxBatchCount = Number.isInteger(configuredLimit) && configuredLimit >= 1 && configuredLimit <= MAX_IMAGE_BATCH_COUNT
      ? configuredLimit : MAX_IMAGE_BATCH_COUNT;
  }

  batchCount(input: unknown): number { return imageBatchCount(input, this.maxBatchCount); }

  readPresentationArt(userId: number, assetId: number, signal: AbortSignal) {
    return this.media.readOwned(userId, assetId, signal);
  }

  async generate(userId: number, conversationId: number, runVersion: number, input: unknown,
    onPreview?: (preview: AgentImagePreview) => Promise<void>,
    ensureActive: () => Promise<void> = async () => {}) {
    const count = this.batchCount(input);
    if (count === 1) return this.generateOne(userId, conversationId, runVersion, input, onPreview, ensureActive);
    const images: Array<Record<string, unknown>> = [];
    for (let index = 0; index < count; index++) {
      await ensureActive();
      try {
        const result = await this.generateOne(userId, conversationId, runVersion,
          imageBatchItemArgs(input, index, count), undefined, ensureActive);
        images.push({ index, status: "completed", ...result });
      } catch {
        images.push({ index, status: "failed", error: "图片生成失败" });
      }
    }
    const completedCount = images.filter(image => image.status === "completed").length;
    if (!completedCount) throw new AgentImageError(502, "本批图片均未能生成，请检查模型配置后重试");
    return { ok: true, requestedCount: count, completedCount, failedCount: count - completedCount, images };
  }

  async generateOne(userId: number, conversationId: number, runVersion: number, input: unknown,
    onPreview?: (preview: AgentImagePreview) => Promise<void>,
    ensureActive: () => Promise<void> = async () => {}) {
    if (!Number.isSafeInteger(userId) || userId < 1 || !input || typeof input !== "object" || Array.isArray(input)) {
      throw new AgentImageError(400, "图片生成参数无效");
    }
    const value = input as Record<string, unknown>;
    const prompt = typeof value.prompt === "string" ? value.prompt.trim() : "";
    const title = typeof value.title === "string" ? value.title.trim().slice(0, 120) : "";
    if (!prompt || prompt.length > 2_000) throw new AgentImageError(400, "图片生成工具缺少有效参数 prompt");
    const outputFormat = value.output_format ?? "png";
    if (outputFormat !== "png" && outputFormat !== "gif") throw new AgentImageError(400, "图片输出格式不支持");
    const gif = outputFormat === "gif";
    const aspectRatio = value.aspect_ratio ?? "1:1";
    if (typeof aspectRatio !== "string" || !ASPECT_RATIO_SIZES[aspectRatio]) throw new AgentImageError(400, "图片画幅比例不支持");
    const frameCount = value.frame_count ?? 9;
    const frameDurationMs = value.frame_duration_ms ?? 200;
    if (gif && (typeof frameCount !== "number" || !Number.isInteger(frameCount) || frameCount < 2 || frameCount > 16
      || typeof frameDurationMs !== "number" || !Number.isInteger(frameDurationMs) || frameDurationMs < 20 || frameDurationMs > 2000)
      || !gif && (value.frame_count !== undefined || value.frame_duration_ms !== undefined)) {
      throw new AgentImageError(400, "GIF 帧数须为 2 到 16，帧间隔须为 20 到 2000 毫秒，且仅用于 GIF 输出");
    }
    if (value.model !== undefined && (typeof value.model !== "string" || !value.model.trim() || value.model.length > 100)) {
      throw new AgentImageError(400, "指定的图片模型无效");
    }
    const referenceAssetIds = parseReferenceAssetIds(
      value.reference_asset_ids,
      4,
      "参考图参数无效，请提供 1 到 4 个有效的素材编号",
    );
    if (gif && referenceAssetIds.length > 0) {
      throw new AgentImageError(400, "GIF 输出暂不支持参考图垫图");
    }
    const referenceImages = await this.loadOwnedReferences(userId, referenceAssetIds, 0, ensureActive);
    const options: AgentImageGenerationOptions = {
      outputFormat,
      size: ASPECT_RATIO_SIZES[aspectRatio],
      ...(gif ? { frameCount: frameCount as number, frameDurationMs: frameDurationMs as number } : {}),
      ...(referenceImages.length > 0 ? { referenceImages } : {}),
    };

    let configured: Awaited<ReturnType<AgentImageModelGateway["candidates"]>>;
    try { configured = await this.gateway.candidates(outputFormat); }
    catch { throw new AgentImageError(503, "图片生成模型配置暂不可用"); }
    let endpoints = configured.endpoints.filter(endpoint =>
      (!gif || endpoint.apiStyle === "IMAGES_GENERATIONS")
      && (!referenceImages.length || endpoint.apiStyle === "CHAT_COMPLETIONS" || endpoint.apiStyle === "IMAGES_GENERATIONS"));
    if (!endpoints.length) {
      throw new AgentImageError(
        503,
        gif
          ? "GIF 生成模型尚未配置，请在功能模型配置中启用 GIF 生成"
          : referenceImages.length > 0
            ? "当前图片模型不支持参考图生成"
            : "图片生成模型尚未配置",
      );
    }
    if (typeof value.model === "string") {
      const requested = value.model.trim().toLowerCase();
      endpoints = endpoints.filter(endpoint => endpoint.model.toLowerCase() === requested
        || /^\d+\.\d+$/.test(requested) && (endpoint.model.toLowerCase() === `gpt-image-${requested}`
          || endpoint.model.toLowerCase().startsWith(`gpt-image-${requested}-`)));
      if (!endpoints.length) throw new AgentImageError(400, "指定的模型未配置当前图片生成能力");
    }

    let generated: Awaited<ReturnType<AgentImageGenerationPort["generate"]>> | null = null;
    let selectedEndpoint = endpoints[0];
    let providerDurationMs = 0;
    let finalPrompt = "";
    const attempts: Array<Record<string, unknown>> = [];
    for (const endpoint of endpoints) {
      await ensureActive();
      const attemptStarted = Date.now();
      try {
        const ratioPrompt = `请严格使用 ${aspectRatio} 画幅（${ASPECT_RATIO_SIZES[aspectRatio]} 像素），不要在方形画布中留白模拟。`;
        const referencePrompt = referenceImages.length > 0
          ? `已附带 ${referenceImages.length} 张参考图（按传入顺序为参考图 1 至参考图 ${referenceImages.length}），请严格锁定并保持参考图中对应人物的面貌特征与服装、场景空间结构或核心道具外观细节一致，按本次描述创作全新镜头画面，不要拼贴或机械照搬参考图构图。`
          : "";
        const candidatePrompt = gif
          ? "生成一段动作连贯、首尾自然衔接的循环 GIF 动画，不要生成分镜拼图。用户要求：" + ratioPrompt + prompt
          : IMAGE_STYLE + ratioPrompt + referencePrompt + prompt;
        const candidate = await this.generator.generate(endpoint, candidatePrompt, options);
        if (gif) {
          try {
            if (candidate.contentType !== "image/gif" || candidate.extension !== "gif") throw new Error("Expected GIF");
            candidate.animation = inspectAnimatedGif(candidate.bytes);
          } catch { throw new AgentImageProviderError("image"); }
        }
        generated = candidate;
        selectedEndpoint = endpoint;
        providerDurationMs = Math.max(0, Date.now() - attemptStarted);
        finalPrompt = candidatePrompt;
        break;
      } catch (error) {
        const stage = error instanceof AgentImageProviderError ? error.stage : "unknown";
        const providerStatus = error instanceof AgentImageProviderError ? error.providerStatus : undefined;
        const networkReason = error instanceof AgentImageProviderError ? error.networkReason : undefined;
        const providerReason = error instanceof AgentImageProviderError ? error.providerReason : undefined;
        const durationMs = Math.max(0, Date.now() - attemptStarted);
        attempts.push({
          providerId: endpoint.providerId,
          model: endpoint.model,
          apiStyle: endpoint.apiStyle,
          stage,
          ...(providerStatus !== undefined ? { providerStatus } : {}),
          ...(networkReason !== undefined ? { networkReason } : {}),
          ...(providerReason !== undefined ? { providerReason } : {}),
          durationMs,
        });
        console.warn("Agent image provider failed", {
          conversationId, runVersion, providerId: endpoint.providerId,
          apiStyle: endpoint.apiStyle,
          stage,
          providerStatus,
          networkReason,
        });
        // A failed provider may be replaced by the next explicitly configured fallback.
      }
    }
    if (!generated) {
      throw new AgentImageError(502, "图片生成模型调用失败，请检查图片模型接口配置或供应商状态", {
        upstreamRequest: {
          models: endpoints.map(endpoint => endpoint.model),
          size: options.size,
          outputFormat,
          ...(referenceAssetIds.length ? { referenceAssetIds } : {}),
          ...(gif ? { frameCount, frameDurationMs } : {}),
        },
        upstreamResponse: {
          status: "failed",
          attempts,
        },
      });
    }
    await ensureActive();

    const resolvedTitle = title || (gif ? "AI 生成 GIF" : "AI 生成图片");
    if (onPreview) {
      // The provider supplied inline bytes. Deliver them before any storage/billing work.
      const chunks: string[] = [];
      for (let offset = 0; offset < generated.bytes.length; offset += 8192) {
        chunks.push(String.fromCharCode(...generated.bytes.subarray(offset, offset + 8192)));
      }
      await onPreview({ url: `data:${generated.contentType};base64,${btoa(chunks.join(""))}`,
        title: resolvedTitle, contentType: generated.contentType, storageStatus: "saving" });
    }
    const originalName = `agent-image-${Date.now()}.${generated.extension}`;
    const generationMeta = JSON.stringify({
      title: resolvedTitle, prompt, style: "tool", model: generated.model, size: generated.size, aspectRatio,
      ...(referenceAssetIds.length ? { referenceAssetIds } : {}),
      ...(gif ? { outputFormat, animation: generated.animation } : {}),
    });
    const asset = await this.storeAndCharge({ userId, generated, originalName, generationMeta, ensureActive });
    return {
      ok: true, assetId: asset.id, url: asset.url,
      ...(asset.publicUrl ? { publicUrl: asset.publicUrl } : {}),
      title: resolvedTitle,
      width: asset.width ?? -1, height: asset.height ?? -1, contentType: asset.contentType,
      model: generated.model, ...(gif ? { animation: generated.animation } : {}),
      ...(referenceAssetIds.length ? { referenceAssetIds } : {}),
      upstreamRequest: {
        providerId: selectedEndpoint.providerId,
        apiStyle: selectedEndpoint.apiStyle,
        route: selectedEndpoint.apiStyle === "IMAGES_GENERATIONS"
          ? (referenceImages.length > 0 ? "/images/edits" : "/images/generations")
          : "/chat/completions",
        model: generated.model,
        aspectRatio,
        size: options.size,
        outputFormat,
        prompt: finalPrompt,
        ...(referenceAssetIds.length ? { referenceAssetIds } : {}),
        ...(gif ? { frameCount, frameDurationMs } : {}),
      },
      upstreamResponse: {
        status: "success",
        providerId: selectedEndpoint.providerId,
        model: generated.model,
        size: generated.size || (asset.width && asset.height ? `${asset.width}x${asset.height}` : options.size ?? ""),
        width: asset.width ?? null,
        height: asset.height ?? null,
        outputBytes: generated.bytes.byteLength,
        contentType: generated.contentType,
        durationMs: providerDurationMs,
        usage: generated.usage,
        ...(attempts.length ? { fallbackAttempts: attempts } : {}),
        ...(gif ? { animation: generated.animation } : {}),
      },
      hint: "图片已生成并保存到你的素材库。如需生成其他图片，请继续描述要求。",
      conversationId, runVersion,
    };
  }

  /**
   * Repaints part of an image the user already owns.
   *
   * The provider receives the original bytes plus the instruction, so the result keeps the
   * page, photo or artwork it started from instead of being drawn again from text.
   */
  async edit(userId: number, conversationId: number, runVersion: number,
    input: { imageAssetId: number; prompt: string; model?: string; singleProviderAttempt?: boolean; referenceAssetIds?: unknown },
    onPreview?: (preview: AgentImagePreview) => Promise<void>,
    ensureActive: () => Promise<void> = async () => {}) {
    if (!Number.isSafeInteger(userId) || userId < 1
      || !Number.isSafeInteger(input.imageAssetId) || input.imageAssetId < 1) {
      throw new AgentImageError(400, "图片编辑参数无效");
    }
    const prompt = input.prompt.trim();
    if (!prompt || prompt.length > 2_000) throw new AgentImageError(400, "图片编辑工具缺少有效参数 prompt");
    if (input.model !== undefined && (typeof input.model !== "string" || !input.model.trim() || input.model.length > 100)) {
      throw new AgentImageError(400, "指定的图片模型无效");
    }
    const extraReferenceIds = parseReferenceAssetIds(
      input.referenceAssetIds,
      3,
      "编辑参考图最多提供 3 个额外素材编号",
    ).filter((id) => id !== input.imageAssetId);
    let source: Awaited<ReturnType<AgentImageMediaPort["readOwned"]>>;
    try { source = await this.media.readOwned(userId, input.imageAssetId); }
    catch { throw new AgentImageError(503, "读取待修改的图片失败"); }
    if (!source) throw new AgentImageError(404, "找不到要修改的图片");
    if (source.bytes.byteLength > MAX_EDIT_SOURCE_BYTES) throw new AgentImageError(413, "待修改的图片超过 20MB");
    const extraReferences = await this.loadOwnedReferences(userId, extraReferenceIds, source.bytes.byteLength, ensureActive);

    let configured: Awaited<ReturnType<AgentImageModelGateway["candidates"]>>;
    try { configured = await this.gateway.candidates("edit"); }
    catch { throw new AgentImageError(503, "图片生成模型配置暂不可用"); }
    // Chat-style endpoints expose no edit route, so they cannot serve this tool.
    let endpoints = configured.endpoints.filter(endpoint => endpoint.apiStyle === "IMAGES_GENERATIONS");
    if (!endpoints.length) throw new AgentImageError(503, "图片编辑模型尚未配置");
    if (input.model) {
      const requested = input.model.trim().toLowerCase();
      endpoints = endpoints.filter(endpoint => endpoint.model.toLowerCase() === requested
        || /^\d+\.\d+$/.test(requested) && (endpoint.model.toLowerCase() === `gpt-image-${requested}`
          || endpoint.model.toLowerCase().startsWith(`gpt-image-${requested}-`)));
      if (!endpoints.length) throw new AgentImageError(400, "指定的模型未配置图片编辑能力");
    }

    if (input.singleProviderAttempt) endpoints = endpoints.slice(0, 1);
    let edited: AgentGeneratedImage | null = null;
    let selectedEndpoint = endpoints[0];
    let providerDurationMs = 0;
    const attempts: Array<Record<string, unknown>> = [];
    for (const endpoint of endpoints) {
      await ensureActive();
      const attemptStarted = Date.now();
      try {
        edited = await this.generator.edit(endpoint, {
          image: source,
          ...(extraReferences.length > 0 ? { referenceImages: extraReferences } : {}),
          prompt,
        });
        selectedEndpoint = endpoint;
        providerDurationMs = Math.max(0, Date.now() - attemptStarted);
        break;
      } catch (error) {
        const stage = error instanceof AgentImageProviderError ? error.stage : "unknown";
        const providerStatus = error instanceof AgentImageProviderError ? error.providerStatus : undefined;
        const networkReason = error instanceof AgentImageProviderError ? error.networkReason : undefined;
        const providerReason = error instanceof AgentImageProviderError ? error.providerReason : undefined;
        attempts.push({
          providerId: endpoint.providerId, model: endpoint.model, apiStyle: endpoint.apiStyle,
          stage,
          ...(providerStatus !== undefined ? { providerStatus } : {}),
          ...(networkReason !== undefined ? { networkReason } : {}),
          ...(providerReason !== undefined ? { providerReason } : {}),
          durationMs: Math.max(0, Date.now() - attemptStarted),
        });
        console.warn("Agent image edit provider failed", {
          conversationId, runVersion, providerId: endpoint.providerId, stage, providerStatus, networkReason,
        });
      }
    }
    if (!edited) {
      throw new AgentImageError(502, "图片编辑模型调用失败，请检查图片模型接口配置或供应商状态", {
        upstreamRequest: {
          route: "/images/edits",
          models: endpoints.map(endpoint => endpoint.model),
          sourceAssetId: input.imageAssetId,
          sourceContentType: source.contentType,
          sourceBytes: source.bytes.byteLength,
        },
        upstreamResponse: { status: "failed", attempts },
      });
    }
    await ensureActive();

    const resolvedTitle = "编辑后的图片";
    if (onPreview) {
      const chunks: string[] = [];
      for (let offset = 0; offset < edited.bytes.length; offset += 8192) {
        chunks.push(String.fromCharCode(...edited.bytes.subarray(offset, offset + 8192)));
      }
      await onPreview({ url: `data:${edited.contentType};base64,${btoa(chunks.join(""))}`,
        title: resolvedTitle, contentType: edited.contentType, storageStatus: "saving" });
    }
    const asset = await this.storeAndCharge({
      userId, generated: edited, ensureActive,
      originalName: `agent-edit-${Date.now()}.${edited.extension}`,
      generationMeta: JSON.stringify({
        title: resolvedTitle, prompt, style: "edit", model: edited.model,
        sourceAssetId: input.imageAssetId, size: edited.size,
        ...(extraReferenceIds.length ? { referenceAssetIds: extraReferenceIds } : {}),
      }),
    });
    return {
      ok: true, assetId: asset.id, url: asset.url,
      ...(asset.publicUrl ? { publicUrl: asset.publicUrl } : {}),
      title: resolvedTitle,
      width: asset.width ?? -1, height: asset.height ?? -1, contentType: asset.contentType,
      model: edited.model,
      ...(extraReferenceIds.length ? { referenceAssetIds: extraReferenceIds } : {}),
      upstreamRequest: {
        providerId: selectedEndpoint.providerId,
        apiStyle: selectedEndpoint.apiStyle,
        route: "/images/edits",
        model: edited.model,
        sourceAssetId: input.imageAssetId,
        sourceContentType: source.contentType,
        sourceBytes: source.bytes.byteLength,
        ...(extraReferenceIds.length ? { referenceAssetIds: extraReferenceIds } : {}),
        prompt,
        ...(input.model ? { requestedModel: input.model } : {}),
      },
      upstreamResponse: {
        status: "success",
        providerId: selectedEndpoint.providerId,
        model: edited.model,
        size: edited.size || (asset.width && asset.height ? `${asset.width}x${asset.height}` : ""),
        width: asset.width ?? null,
        height: asset.height ?? null,
        outputBytes: edited.bytes.byteLength,
        contentType: edited.contentType,
        durationMs: providerDurationMs,
        usage: edited.usage,
        ...(attempts.length ? { fallbackAttempts: attempts } : {}),
      },
      hint: "图片已按你的要求修改并保存到素材库。",
      conversationId, runVersion,
    };
  }

  private async loadOwnedReferences(
    userId: number,
    assetIds: number[],
    initialBytes: number,
    ensureActive: () => Promise<void>,
  ): Promise<Array<{ bytes: Uint8Array; contentType: string }>> {
    if (assetIds.length === 0) return [];
    if (typeof this.media.readOwned !== "function") {
      throw new AgentImageError(503, "读取参考图失败");
    }
    const loaded: Array<{ bytes: Uint8Array; contentType: string }> = [];
    let totalBytes = initialBytes;
    for (const refId of assetIds) {
      await ensureActive();
      let ref: Awaited<ReturnType<AgentImageMediaPort["readOwned"]>>;
      try {
        ref = await this.media.readOwned(userId, refId);
      } catch {
        throw new AgentImageError(503, "读取参考图失败");
      }
      if (!ref) {
        throw new AgentImageError(404, "找不到属于当前用户的参考图素材");
      }
      if (ref.bytes.byteLength > MAX_EDIT_SOURCE_BYTES) {
        throw new AgentImageError(413, "参考图总大小超过 24MB，请减少参考图数量");
      }
      totalBytes += ref.bytes.byteLength;
      if (totalBytes > MAX_REFERENCE_TOTAL_BYTES) {
        throw new AgentImageError(413, "参考图总大小超过 24MB，请减少参考图数量");
      }
      loaded.push(ref);
    }
    return loaded;
  }

  /** Persists generated bytes then records the charge; both steps must not be silently skipped. */
  private async storeAndCharge(input: {
    userId: number;
    generated: AgentGeneratedImage;
    originalName: string;
    generationMeta: string;
    ensureActive: () => Promise<void>;
  }): Promise<AgentImageAsset> {
    await input.ensureActive();
    let asset: AgentImageAsset;
    try {
      asset = await this.media.recordGenerated(input.userId, input.originalName,
        input.generated.contentType, input.generated.bytes, input.generationMeta);
    } catch {
      throw new AgentImageError(503, "图片已经生成，但保存到素材库失败");
    }
    await input.ensureActive();
    try {
      await this.billing.chargeTokens({
        userId: input.userId,
        bizType: "blog-agent-illustration",
        bizKey: `agent-image:${asset.id}`,
        bizRef: `asset:${asset.id}`,
        inputTokens: input.generated.usage.inputTokens,
        outputTokens: input.generated.usage.outputTokens,
        cachedTokens: input.generated.usage.cachedTokens,
        model: input.generated.model,
        remark: "智能体生成图片",
      });
    } catch {
      throw new AgentImageError(503, "图片已经保存到素材库，但积分扣费记录失败");
    }
    return asset;
  }

  async findOwned(userId: number, rawId: unknown) {
    const id = typeof rawId === "number" && Number.isSafeInteger(rawId) ? rawId
      : typeof rawId === "string" && /^[1-9]\d{0,15}$/.test(rawId) ? Number(rawId) : 0;
    if (!Number.isSafeInteger(userId) || userId < 1 || id < 1) throw new AgentImageError(400, "图片素材 ID 无效");
    const asset = await this.media.findOwned(userId, id);
    if (!asset) throw new AgentImageError(404, "找不到属于当前用户的图片素材");
    return {
      assetId: asset.id,
      url: asset.url,
      ...(asset.publicUrl ? { publicUrl: asset.publicUrl } : {}),
      title: asset.originalName || "图片素材",
      contentType: asset.contentType,
    };
  }
}
