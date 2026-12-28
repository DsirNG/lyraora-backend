import { isEffortList } from "@dinqor/worker-runtime/reasoning";
import { ModelProbeService } from "./services/model-probe-service.js";
import { HttpModelProbeMapper } from "./mappers/http-model-probe-mapper.js";
import { ModelProviderBalanceService, normalizeBalanceProvider } from "./services/model-provider-balance-service.js";
import { HttpModelProviderBalanceMapper } from "./mappers/http-model-provider-balance-mapper.js";
import { apiError, jsonResponse, maskSecret } from "@dinqor/worker-runtime";
import type { ModelProviderRecord } from "./interfaces/model-provider-repository.js";
import type { FeatureModelConfigRecord } from "./interfaces/feature-model-config-repository.js";
import { ModelProviderService, type ModelProviderMutation } from "./services/model-provider-service.js";
import { FeatureModelConfigService, MODEL_FEATURES } from "./services/feature-model-config-service.js";
import { WechatCredentialService } from "./services/wechat-credential-service.js";
import { VirtualPaySettingsService } from "./services/virtual-pay-settings-service.js";
import { decryptSecret } from "./services/secret-service.js";

export { decryptSecret };

export interface AdminUser {
  id: number;
  role: string;
}

export interface AdminEnvironment {
  ADMIN_MODEL_GATEWAY_ENABLED?: string;
  MODEL_PROVIDER_ENCRYPTION_KEY?: string;
  WECHAT_CREDENTIAL_ENCRYPTION_KEY?: string;
  resolveUser?: UserResolver;
}

type UserResolver = (request: Request) => Promise<AdminUser | Response>;
type JsonObject = Record<string, unknown>;

const MAX_BODY_BYTES = 32 * 1024;
const MAX_IMAGE_EDIT_BYTES = 12 * 1024 * 1024;
const MAX_IMAGE_DATA_URL_LENGTH = 6 * 1024 * 1024;

function success(data: unknown): Response {
  return jsonResponse({ code: 200, message: "success", data });
}

async function readObject(request: Request, maxBodyBytes = MAX_BODY_BYTES): Promise<JsonObject | Response> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength && Number(declaredLength) > maxBodyBytes) return apiError(413, "请求内容过大");
  if (!request.body) return apiError(400, "请求内容格式不正确");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBodyBytes) {
        await reader.cancel();
        return apiError(413, "请求内容过大");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as JsonObject
      : apiError(400, "请求内容格式不正确");
  } catch {
    return apiError(400, "请求内容格式不正确");
  }
}


async function requireAdmin(request: Request, resolveUser: UserResolver): Promise<Response | null> {
  const user = await resolveUser(request);
  if (user instanceof Response) return user;
  return user.role === "ADMIN" ? null : apiError(403, "无权访问");
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value.trim() : null;
}

function positiveId(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return NaN;
  return value;
}

function modelGatewayEnabled(env: AdminEnvironment): boolean {
  return env.ADMIN_MODEL_GATEWAY_ENABLED === "true";
}

function parseProviderModels(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 200
    || !value.every((model) => typeof model === "string" && model.trim().length > 0 && model.trim().length <= 100)) return null;
  return JSON.stringify([...new Set(value.map((model: string) => model.trim()))]);
}

async function providerView(row: ModelProviderRecord, encryptionKey?: string) {
  const [decrypted, decryptedBalanceToken] = await Promise.all([
    row.encryptedApiKey ? decryptSecret(row.encryptedApiKey, encryptionKey) : Promise.resolve(null),
    row.encryptedBalanceToken ? decryptSecret(row.encryptedBalanceToken, encryptionKey) : Promise.resolve(null),
  ]);
  return {
    id: Number(row.id),
    name: row.name,
    vendor: row.vendor,
    baseUrl: row.baseUrl,
    apiKeyConfigured: Boolean(row.encryptedApiKey),
    apiKeyHint: maskSecret(decrypted),
    balanceProvider: row.balanceProvider ?? null,
    balanceTokenConfigured: Boolean(row.encryptedBalanceToken),
    balanceTokenHint: maskSecret(decryptedBalanceToken),
    balanceUserId: row.balanceUserId ?? null,
    models: JSON.parse(row.modelsJson ?? "[]"),
    description: row.description,
    enabled: Boolean(row.enabled),
    priority: Number(row.priority ?? 0),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function providerMutationError(result: ModelProviderMutation): Response | null {
  if (result.kind === "duplicate") return apiError(400, "供应商名称已存在");
  if (result.kind === "encryption_unavailable") return apiError(503, "模型供应商加密密钥未正确配置");
  if (result.kind === "save_failed") return apiError(503, "供应商保存失败");
  if (result.kind === "missing") return apiError(404, "供应商不存在");
  return null;
}

async function modelProviders(
  request: Request,
  env: AdminEnvironment,
  url: URL,
  service: ModelProviderService,
): Promise<Response | null> {
  const collection = url.pathname === "/api/admin/model-providers";
  const enabledMatch = url.pathname.match(/^\/api\/admin\/model-providers\/(\d+)\/enabled$/);
  const itemMatch = url.pathname.match(/^\/api\/admin\/model-providers\/(\d+)$/);
  if (!collection && !enabledMatch && !itemMatch) return null;
  const methods = collection ? ["GET", "POST"] : enabledMatch ? ["PATCH"] : ["PUT", "DELETE"];
  if (!methods.includes(request.method)) return null;
  const auth = await requireAdmin(request, env.resolveUser!);
  if (auth) return auth;
  if (!modelGatewayEnabled(env)) {
    return apiError(503, "模型供应商管理未启用，请在管理端“模型接入与默认回退”中开启模型网关");
  }

  if (collection && request.method === "GET") {
    const rows = await service.list();
    return success(await Promise.all(rows.map((row) => providerView(row, env.MODEL_PROVIDER_ENCRYPTION_KEY))));
  }

  if (collection && request.method === "POST") {
    const body = await readObject(request);
    if (body instanceof Response) return body;
    const modelsJson = parseProviderModels(body.models);
    if (modelsJson === null) return apiError(400, "请求内容格式不正确");
    const name = text(body.name);
    const vendor = text(body.vendor);
    const baseUrl = text(body.baseUrl);
    const apiKey = text(body.apiKey);
    const description = text(body.description);
    const balanceProvider = body.balanceProvider === undefined ? null : normalizeBalanceProvider(body.balanceProvider);
    const balanceToken = text(body.balanceToken);
    const balanceUserId = text(body.balanceUserId);
    const enabled = body.enabled === undefined ? true : body.enabled;
    const priority = body.priority === undefined ? 0 : body.priority;
    if (!name || name.length > 100) return apiError(400, "供应商名称不能为空且不超过 100 个字符");
    if (!vendor || vendor.length > 50) return apiError(400, "协议类型不能为空");
    if (!baseUrl || (!baseUrl.startsWith("http://") && !baseUrl.startsWith("https://"))) {
      return apiError(400, "API 基础地址必须以 http(s):// 开头");
    }
    if (baseUrl.length > 255) return apiError(400, "API 基础地址过长");
    if (description && description.length > 500) return apiError(400, "备注不能超过 500 个字符");
    if (!apiKey) return apiError(400, "API 密钥不能为空");
    if (apiKey.length > 4096) return apiError(400, "API 密钥过长");
    if (balanceProvider === undefined) return apiError(400, "不支持的余额查询协议类型");
    if (balanceToken && balanceToken.length > 4096) return apiError(400, "面板访问令牌过长");
    if (balanceUserId && balanceUserId.length > 64) return apiError(400, "面板用户 ID 过长");
    if (typeof enabled !== "boolean") return apiError(400, "enabled 必须为布尔值");
    if (typeof priority !== "number" || !Number.isSafeInteger(priority)
      || priority < -2_147_483_648 || priority > 2_147_483_647) return apiError(400, "priority 格式不正确");
    const result = await service.create({
      modelsJson,
      name,
      vendor: vendor.toUpperCase() === "OPENAI_COMPATIBLE" ? "OPENAI_COMPATIBLE" : vendor,
      baseUrl,
      apiKey,
      balanceProvider,
      balanceToken: balanceToken || null,
      balanceUserId: balanceUserId || null,
      description: description || null,
      enabled,
      priority,
    }, env.MODEL_PROVIDER_ENCRYPTION_KEY);
    const error = providerMutationError(result);
    if (error) return error;
    return result.kind === "saved" ? success(await providerView(result.provider, env.MODEL_PROVIDER_ENCRYPTION_KEY)) : apiError(503, "供应商保存失败");
  }

  const id = Number((enabledMatch ?? itemMatch)?.[1]);
  if (!Number.isSafeInteger(id) || id < 1) return apiError(400, "供应商 ID 格式不正确");

  if (enabledMatch) {
    const body = await readObject(request);
    if (body instanceof Response) return body;
    if (typeof body.enabled !== "boolean") return apiError(400, "enabled 必须为布尔值");
    const result = await service.setEnabled(id, body.enabled);
    const error = providerMutationError(result);
    if (error) return error;
    return result.kind === "saved" ? success(await providerView(result.provider, env.MODEL_PROVIDER_ENCRYPTION_KEY)) : apiError(404, "供应商不存在");
  }

  if (itemMatch && request.method === "DELETE") {
    const result = await service.delete(id);
    if (result.kind === "missing") return apiError(404, "供应商不存在");
    if (result.kind === "referenced") {
      return apiError(409, "该供应商仍被功能模型配置引用，请先移除相关配置再删除");
    }
    return success(null);
  }

  const body = await readObject(request);
  if (body instanceof Response) return body;
  const modelsJson = parseProviderModels(body.models);
  if (modelsJson === null) return apiError(400, "请求内容格式不正确");
  const name = text(body.name);
  const vendor = text(body.vendor);
  const baseUrl = text(body.baseUrl);
  const description = text(body.description);
  const apiKey = text(body.apiKey);
  const hasBalanceProvider = Object.prototype.hasOwnProperty.call(body, "balanceProvider");
  const balanceProvider = hasBalanceProvider ? normalizeBalanceProvider(body.balanceProvider) : undefined;
  const balanceToken = text(body.balanceToken);
  const clearBalanceToken = body.clearBalanceToken === true;
  const hasBalanceUserId = Object.prototype.hasOwnProperty.call(body, "balanceUserId");
  const balanceUserId = hasBalanceUserId ? (text(body.balanceUserId) || null) : undefined;
  const enabled = body.enabled === undefined ? true : body.enabled;
  const priority = body.priority === undefined ? 0 : body.priority;
  if (!name || name.length > 100) return apiError(400, "供应商名称不能为空且不超过 100 个字符");
  if (!vendor || vendor.length > 50) return apiError(400, "协议类型不能为空");
  if (!baseUrl || (!baseUrl.startsWith("http://") && !baseUrl.startsWith("https://"))) {
    return apiError(400, "API 基础地址必须以 http(s):// 开头");
  }
  if (baseUrl.length > 255) return apiError(400, "API 基础地址过长");
  if (description && description.length > 500) return apiError(400, "备注不能超过 500 个字符");
  if (apiKey && apiKey.length > 4096) return apiError(400, "API 密钥过长");
  if (hasBalanceProvider && balanceProvider === undefined) return apiError(400, "不支持的余额查询协议类型");
  if (balanceToken && balanceToken.length > 4096) return apiError(400, "面板访问令牌过长");
  if (balanceUserId && balanceUserId.length > 64) return apiError(400, "面板用户 ID 过长");
  if (typeof enabled !== "boolean") return apiError(400, "enabled 必须为布尔值");
  if (typeof priority !== "number" || !Number.isSafeInteger(priority)
    || priority < -2_147_483_648 || priority > 2_147_483_647) return apiError(400, "priority 格式不正确");
  const result = await service.update(id, {
    modelsJson,
    name,
    vendor: vendor.toUpperCase() === "OPENAI_COMPATIBLE" ? "OPENAI_COMPATIBLE" : vendor,
    baseUrl,
    apiKey: apiKey || "",
    balanceProvider,
    balanceToken: balanceToken || null,
    clearBalanceToken,
    balanceUserId,
    description: description || null,
    enabled,
    priority,
  }, env.MODEL_PROVIDER_ENCRYPTION_KEY);
  const error = providerMutationError(result);
  if (error) return error;
  return result.kind === "saved" ? success(await providerView(result.provider, env.MODEL_PROVIDER_ENCRYPTION_KEY)) : apiError(404, "供应商不存在");
}

function parseSelectableModels(raw?: string | null) {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function featureView(row: FeatureModelConfigRecord) {
  return {
    featureKey: row.featureKey,
    enabled: Boolean(row.enabled),
    primaryProviderId: row.primaryProviderId == null ? null : Number(row.primaryProviderId),
    primaryModel: row.primaryModel ?? null,
    primaryApiStyle: row.primaryApiStyle ?? null,
    fallbackProviderId: row.fallbackProviderId == null ? null : Number(row.fallbackProviderId),
    fallbackModel: row.fallbackModel ?? null,
    fallbackApiStyle: row.fallbackApiStyle ?? null,
    selectableModels: parseSelectableModels(row.selectableModelsJson),
    updatedAt: row.updatedAt ?? null,
  };
}

async function featureConfigs(
  request: Request,
  env: AdminEnvironment,
  url: URL,
  service: FeatureModelConfigService,
): Promise<Response | null> {
  const collection = url.pathname === "/api/admin/feature-model-configs";
  const match = url.pathname.match(/^\/api\/admin\/feature-model-configs\/([^/]+)$/);
  if (!collection && !match) return null;
  if (!(collection && request.method === "GET") && !(match && request.method === "PUT")) return null;
  const auth = await requireAdmin(request, env.resolveUser!);
  if (auth) return auth;
  if (!modelGatewayEnabled(env)) {
    return apiError(503, "模型供应商管理未启用，请在管理端“模型接入与默认回退”中开启模型网关");
  }
  if (collection) {
    return success((await service.list()).map(featureView));
  }
  const featureKey = decodeURIComponent(match?.[1] ?? "");
  if (!MODEL_FEATURES.includes(featureKey)) return apiError(400, `未知的功能标识: ${featureKey}`);
  const body = await readObject(request);
  if (body instanceof Response) return body;
  const enabled = body.enabled === true;
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") return apiError(400, "enabled 必须为布尔值");
  const primaryProviderId = positiveId(body.primaryProviderId);
  const fallbackProviderId = positiveId(body.fallbackProviderId);
  if (Number.isNaN(primaryProviderId) || Number.isNaN(fallbackProviderId)) return apiError(400, "供应商 ID 格式不正确");
  const primaryModelRaw = text(body.primaryModel);
  const fallbackModelRaw = text(body.fallbackModel);
  const primaryModel = primaryModelRaw || null;
  const fallbackModel = fallbackModelRaw || null;
  if (primaryModel && primaryModel.length > 100 || fallbackModel && fallbackModel.length > 100) {
    return apiError(400, "模型名不能超过 100 个字符");
  }
  const primaryApiStyleRaw = text(body.primaryApiStyle);
  const fallbackApiStyleRaw = text(body.fallbackApiStyle);
  const primaryApiStyle = primaryApiStyleRaw || null;
  const fallbackApiStyle = fallbackApiStyleRaw || null;
  let selectableModels = null;
  if (body.selectableModels !== undefined && body.selectableModels !== null) {
    if (!Array.isArray(body.selectableModels)) {
      return apiError(400, "可选模型列表必须是数组");
    }
    selectableModels = [];
    for (const rawItem of body.selectableModels) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
        return apiError(400, "可选模型条目格式不正确");
      }
      const item = rawItem as Record<string, unknown>;
      const itemPrimaryId = positiveId(item.primaryProviderId);
      const itemFallbackId = positiveId(item.fallbackProviderId);
      if (Number.isNaN(itemPrimaryId) || Number.isNaN(itemFallbackId) || itemPrimaryId === null) {
        return apiError(400, "供应商 ID 格式不正确");
      }
      if (item.reasoningEfforts !== undefined && !isEffortList(item.reasoningEfforts)) {
        return apiError(400, "模型思考档位无效或重复");
      }
      selectableModels.push({
        reasoningEfforts: item.reasoningEfforts,
        model: text(item.model) || "",
        label: text(item.label) || undefined,
        isDefault: item.isDefault === true,
        primaryProviderId: itemPrimaryId,
        primaryApiStyle: text(item.primaryApiStyle) || "RESPONSES",
        fallbackProviderId: itemFallbackId,
        fallbackApiStyle: itemFallbackId ? (text(item.fallbackApiStyle) || "RESPONSES") : null,
      });
    }
  }
  const result = await service.save({
    featureKey,
    enabled,
    primaryProviderId,
    primaryModel,
    primaryApiStyle,
    fallbackProviderId,
    fallbackModel,
    fallbackApiStyle,
    selectableModels,
  });
  return result.kind === "saved"
    ? success(featureView(result.config))
    : apiError(400, result.message);
}

async function wechatCredential(
  request: Request,
  env: AdminEnvironment,
  url: URL,
  service: WechatCredentialService,
): Promise<Response | null> {
  if (url.pathname !== "/api/admin/wechat-credential"
    || !["GET", "PUT", "DELETE"].includes(request.method)) return null;
  const auth = await requireAdmin(request, env.resolveUser!);
  if (auth) return auth;
  if (request.method === "GET") return success(await service.adminView(env.WECHAT_CREDENTIAL_ENCRYPTION_KEY));
  if (request.method === "DELETE") {
    await service.deleteAdminCredential();
    return success(null);
  }
  const body = await readObject(request);
  if (body instanceof Response) return body;
  const appId = text(body.appId);
  const appSecret = text(body.appSecret);
  if (!appId) return apiError(400, "AppID 不能为空");
  if (appId.length > 100) return apiError(400, "AppID 过长");
  if (body.appSecret != null && typeof body.appSecret !== "string") return apiError(400, "Invalid AppSecret");
  const envVersion = body.envVersion;
  if (envVersion !== undefined && (typeof envVersion !== "string" || !["develop", "trial", "release"].includes(envVersion))) return apiError(400, "Invalid WeChat environment");
  if (appSecret && appSecret.length > 200) return apiError(400, "AppSecret 过长");
  const result = await service.saveAdminCredential(appId, appSecret ?? "", env.WECHAT_CREDENTIAL_ENCRYPTION_KEY, envVersion as "develop" | "trial" | "release" | undefined);
  if (result.kind === "secret_required") return apiError(400, "AppSecret 不能为空");
  if (result.kind === "unconfigured") return apiError(400, "微信加密密钥未配置，无法保存凭据");
  return result.kind === "saved" ? success(result.view) : apiError(503, "微信凭据保存失败");
}

function productInput(value: unknown): { productId: string; priceCents: number; durationDays: number } | null {
  if (value === undefined || value === null) return { productId: "", priceCents: 0, durationDays: 30 };
  if (typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as JsonObject;
  const productId = row.productId === undefined || row.productId === null ? "" : text(row.productId);
  if (productId === null || productId.length > 100
    || typeof row.priceCents !== "number" || !Number.isSafeInteger(row.priceCents)
    || typeof row.durationDays !== "number" || !Number.isSafeInteger(row.durationDays)) return null;
  return { productId, priceCents: row.priceCents, durationDays: row.durationDays };
}

async function virtualPaySettings(
  request: Request,
  env: AdminEnvironment,
  url: URL,
  service: VirtualPaySettingsService,
): Promise<Response | null> {
  if (url.pathname !== "/api/admin/virtual-pay-settings" || !["GET", "PUT"].includes(request.method)) return null;
  const auth = await requireAdmin(request, env.resolveUser!);
  if (auth) return auth;
  if (request.method === "GET") return success(await service.get(env.WECHAT_CREDENTIAL_ENCRYPTION_KEY));
  const body = await readObject(request);
  if (body instanceof Response) return body;
  if (typeof body.enabled !== "boolean") return apiError(400, "enabled 必须为布尔值");
  const offerId = text(body.offerId);
  const appKey = text(body.appKey);
  if (offerId === null || offerId.length > 100) return apiError(400, "OfferID 格式不正确");
  if (appKey && appKey.length > 200) return apiError(400, "AppKey 过长");
  const plus = productInput(body.plus);
  const pro = productInput(body.pro);
  const ultra = productInput(body.ultra);
  if (!plus || !pro || !ultra) return apiError(400, "PLUS、PRO、ULTRA 商品配置格式不正确");
  const result = await service.save({ enabled: body.enabled, offerId, appKey: appKey ?? "", plus, pro, ultra },
    env.WECHAT_CREDENTIAL_ENCRYPTION_KEY);
  if (result.kind === "invalid") return apiError(400, result.message);
  return result.kind === "saved" ? success(result.view) : apiError(503, "虚拟支付配置保存失败");
}

async function modelProbe(request: Request, env: AdminEnvironment, url: URL, providers: ModelProviderService): Promise<Response | null> {
  const providerTest = url.pathname === "/api/admin/model-providers/test";
  const imageEditTest = url.pathname === "/api/admin/model-providers/test-image-edit";
  const featureTest = url.pathname.match(/^\/api\/admin\/feature-model-configs\/([^/]+)\/test$/);
  if ((!providerTest && !imageEditTest && !featureTest) || request.method !== "POST") return null;
  const auth = await requireAdmin(request, env.resolveUser!);
  if (auth) return auth;
  if (!modelGatewayEnabled(env)) return apiError(503, "模型供应商管理尚未启用");
  const body = await readObject(request, imageEditTest ? MAX_IMAGE_EDIT_BYTES : featureTest ? 3 * 1024 * 1024 : MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  const providerId = positiveId(body.providerId);
  const baseUrl = text(body.baseUrl) || undefined;
  const apiKey = text(body.apiKey) || undefined;
  const model = text(body.model) || undefined;
  const apiStyle = text(body.apiStyle) || undefined;
  const featureKey = featureTest?.[1];
  if (Number.isNaN(providerId) || (baseUrl && baseUrl.length > 255) || (apiKey && apiKey.length > 4096)) return apiError(400, "测试参数格式不正确");
  if (providerTest && !providerId && (!baseUrl || !apiKey)) return apiError(400, "请填写基础地址和 API 密钥");
  if (imageEditTest) {
    if (!providerId || !model || model.length > 100) return apiError(400, "请完整填写供应商和模型");
    const image = text(body.image) || undefined;
    const mask = text(body.mask) || undefined;
    const prompt = text(body.prompt) || undefined;
    if ((image && !image.startsWith("data:image/")) || (mask && !mask.startsWith("data:image/"))) {
      return apiError(400, "图片格式不正确");
    }
    if ((image?.length ?? 0) > MAX_IMAGE_DATA_URL_LENGTH || (mask?.length ?? 0) > MAX_IMAGE_DATA_URL_LENGTH) {
      return apiError(413, "图片过大");
    }
    if (image && !mask) return apiError(400, "请同时提供待修改图片和掩膜");
    const result = await new ModelProbeService(providers, new HttpModelProbeMapper())
      .testImageEdit({ providerId, model, image, mask, prompt }, env.MODEL_PROVIDER_ENCRYPTION_KEY);
    return jsonResponse({ code: 200, message: result.ok ? "测试通过" : "测试未通过", data: result });
  }
  if (featureKey) {
    const styles = featureKey === "blog_agent_gif" || featureKey === "blog_agent_image_edit" ? ["IMAGES_GENERATIONS"] : featureKey === "recitation_asr" ? ["DASHSCOPE_ASR"] : featureKey === "blog_agent_image"
      ? ["IMAGES_GENERATIONS", "CHAT_COMPLETIONS", "CHAT_PROMPT"] : ["CHAT_COMPLETIONS", "RESPONSES"];
    if (!MODEL_FEATURES.includes(featureKey) || !providerId || !model || model.length > 100 || !apiStyle || !styles.includes(apiStyle)) return apiError(400, "请完整填写供应商、模型和接口风格");
  }
  const prompt = text(body.prompt) || undefined;
  const messages = body.messages ?? [];
  const imageDataUrl = text(body.imageDataUrl) || undefined;
  const maxOutputTokens = body.maxOutputTokens;
  const imageSize = text(body.imageSize) || undefined;
  const frameCount = body.frameCount;
  const frameDurationMs = body.frameDurationMs;
  if ((frameCount !== undefined || frameDurationMs !== undefined) && featureKey !== "blog_agent_gif") return apiError(400, "动画参数仅用于 GIF 输出");
  if (frameCount !== undefined && (typeof frameCount !== "number" || !Number.isInteger(frameCount) || frameCount < 2 || frameCount > 16)
    || frameDurationMs !== undefined && (typeof frameDurationMs !== "number" || !Number.isInteger(frameDurationMs) || frameDurationMs < 20 || frameDurationMs > 2000)) {
    return apiError(400, "GIF 帧数须为 2 到 16，帧间隔须为 20 到 2000 毫秒");
  }
  if (featureKey) {
    if (!prompt || prompt.length > 8000) return apiError(400, "请输入提示词，且不超过 8000 个字符");
    if (!Array.isArray(messages) || messages.length > 16 || messages.some((message) => {
      const row = message && typeof message === "object" ? message as JsonObject : {};
      return !["user", "assistant"].includes(String(row.role)) || typeof row.content !== "string" || row.content.length > 24000;
    }) || JSON.stringify(messages).length > 32000) return apiError(400, "测试对话历史过长或格式不正确，请清空对话后重试");
    if (maxOutputTokens !== undefined && (typeof maxOutputTokens !== "number" || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 8192)) return apiError(400, "输出 token 上限必须为 1 到 8192 的整数");
    if (imageSize && !(featureKey === "blog_agent_gif" ? ["auto", "256x256", "512x512"] : ["256x256", "512x512", "1024x1024", "1024x1536", "1536x1024", "1792x1024", "1024x1792"]).includes(imageSize)) return apiError(400, "图片尺寸不支持");
    if (imageDataUrl && (imageDataUrl.length > 2_800_000 || !/^data:image\/(png|jpeg|webp);base64,[a-z0-9+/]+={0,2}$/i.test(imageDataUrl))) return apiError(400, "测试图片必须为不超过 2MB 的 PNG、JPEG 或 WebP 图片");
    if (featureKey === "img2three_vision" && !imageDataUrl) return apiError(400, "请上传用于视觉模型测试的图片");
  }
  const result = await new ModelProbeService(providers, new HttpModelProbeMapper()).test({
    providerId: providerId ?? undefined, baseUrl: providerTest ? baseUrl : undefined,
    apiKey: providerTest ? apiKey : undefined, model: featureKey ? model : undefined,
    apiStyle: featureKey ? apiStyle : undefined, featureKey,
    ...(featureKey ? { prompt, messages: messages as import("./interfaces/model-probe.js").ModelProbeMessage[], imageDataUrl, maxOutputTokens: maxOutputTokens as number | undefined, imageSize, frameCount: frameCount as number | undefined, frameDurationMs: frameDurationMs as number | undefined } : {}),
  }, env.MODEL_PROVIDER_ENCRYPTION_KEY);
  return jsonResponse({ code: 200, message: result.ok ? "测试通过" : "测试未通过", data: result });
}

async function modelProviderBalance(
  request: Request,
  env: AdminEnvironment,
  url: URL,
  providers: ModelProviderService,
): Promise<Response | null> {
  const itemMatch = url.pathname.match(/^\/api\/admin\/model-providers\/(\d+)\/balance$/);
  const testEndpoint = url.pathname === "/api/admin/model-providers/balance";
  if ((!itemMatch || request.method !== "GET") && (!testEndpoint || request.method !== "POST")) return null;
  const auth = await requireAdmin(request, env.resolveUser!);
  if (auth) return auth;
  if (!modelGatewayEnabled(env)) {
    return apiError(503, "模型供应商管理尚未启用");
  }

  const balanceService = new ModelProviderBalanceService(providers, new HttpModelProviderBalanceMapper());
  if (itemMatch) {
    const id = Number(itemMatch[1]);
    if (!Number.isSafeInteger(id) || id < 1) return apiError(400, "供应商 ID 格式不正确");
    const result = await balanceService.queryForProvider(id, env.MODEL_PROVIDER_ENCRYPTION_KEY);
    if (!result) return apiError(404, "供应商不存在");
    return jsonResponse({ code: 200, message: result.ok ? "查询成功" : (result.message || "查询失败"), data: result });
  }

  const body = await readObject(request);
  if (body instanceof Response) return body;
  const providerId = positiveId(body.providerId);
  const baseUrl = text(body.baseUrl) || undefined;
  const apiKey = text(body.apiKey) || undefined;
  const balanceProvider = normalizeBalanceProvider(body.balanceProvider);
  const balanceToken = text(body.balanceToken) || undefined;
  const balanceUserId = Object.prototype.hasOwnProperty.call(body, "balanceUserId")
    ? (text(body.balanceUserId) || null)
    : undefined;
  if (Number.isNaN(providerId) || !balanceProvider) return apiError(400, "请选择支持的余额查询协议类型");
  if ((baseUrl && baseUrl.length > 255) || (apiKey && apiKey.length > 4096)
    || (balanceToken && balanceToken.length > 4096) || (balanceUserId && balanceUserId.length > 64)) {
    return apiError(400, "余额查询参数格式不正确");
  }
  if (!providerId && !baseUrl) return apiError(400, "请先填写基础地址");
  const result = await balanceService.testBalance({
    providerId: providerId ?? undefined,
    baseUrl,
    apiKey,
    balanceProvider,
    balanceToken,
    balanceUserId,
  }, env.MODEL_PROVIDER_ENCRYPTION_KEY);
  return jsonResponse({ code: 200, message: result.ok ? "查询成功" : (result.message || "查询失败"), data: result });
}

export async function handleAdminSettingsRequest(
  request: Request,
  env: AdminEnvironment & { resolveUser: UserResolver },
  providers: ModelProviderService,
  featureModelConfigs: FeatureModelConfigService,
  wechatCredentials: WechatCredentialService,
  virtualPay: VirtualPaySettingsService,
): Promise<Response | null> {
  const url = new URL(request.url);
  return await modelProbe(request, env, url, providers)
    ?? await modelProviderBalance(request, env, url, providers)
    ?? await modelProviders(request, env, url, providers)
    ?? await featureConfigs(request, env, url, featureModelConfigs)
    ?? await wechatCredential(request, env, url, wechatCredentials)
    ?? await virtualPaySettings(request, env, url, virtualPay);
}
