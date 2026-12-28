import type {
  FeatureModelConfigInput,
  FeatureModelConfigRecord,
  FeatureModelConfigRepository,
  SelectableChatModelConfig,
} from "../interfaces/feature-model-config-repository.js";

export const MODEL_FEATURES = ["agent", "blog_agent", "blog_agent_image", "blog_agent_gif", "blog_agent_image_edit", "img2three_vision", "recitation_asr"];
const API_STYLES = ["IMAGES_GENERATIONS", "CHAT_COMPLETIONS", "CHAT_PROMPT", "RESPONSES", "DASHSCOPE_ASR"];
const CHAT_API_STYLES = ["RESPONSES", "CHAT_COMPLETIONS"];

export type FeatureModelConfigResult =
  | { kind: "saved"; config: FeatureModelConfigRecord }
  | { kind: "invalid"; message: string };

function defaultConfig(featureKey: string): FeatureModelConfigRecord {
  return {
    featureKey,
    enabled: 0,
    primaryProviderId: null,
    primaryModel: null,
    primaryApiStyle: null,
    fallbackProviderId: null,
    fallbackModel: null,
    fallbackApiStyle: null,
    selectableModelsJson: null,
    updatedAt: null,
  };
}

export class FeatureModelConfigService {
  constructor(private readonly configs: FeatureModelConfigRepository) {}

  async list(): Promise<FeatureModelConfigRecord[]> {
    const rows = await this.configs.listFeatureConfigs();
    return MODEL_FEATURES.map((key) => rows.find((row) => row.featureKey === key) ?? defaultConfig(key));
  }

  async save(input: FeatureModelConfigInput): Promise<FeatureModelConfigResult> {
    if (!MODEL_FEATURES.includes(input.featureKey)) return { kind: "invalid", message: "未知的功能标识" };
    if (input.featureKey === "blog_agent_gif" && [input.primaryApiStyle, input.fallbackApiStyle]
      .some(style => style && style !== "IMAGES_GENERATIONS")) {
      return { kind: "invalid", message: "GIF 生成功能只支持 IMAGES_GENERATIONS 接口风格" };
    }
    if (input.featureKey === "blog_agent_image_edit" && [input.primaryApiStyle, input.fallbackApiStyle]
      .some(style => style && style !== "IMAGES_GENERATIONS")) {
      return { kind: "invalid", message: "图片编辑功能只支持 IMAGES_GENERATIONS 接口风格" };
    }
    const styles = [input.primaryApiStyle, input.fallbackApiStyle];
    for (const style of styles) {
      if (style && !API_STYLES.includes(style)) {
        return { kind: "invalid", message: `接口风格必须是 ${API_STYLES.join(" / ")}` };
      }
      if (style && input.featureKey === "blog_agent_image" && style === "RESPONSES") {
        return { kind: "invalid", message: "图片生成功能不支持 RESPONSES 接口风格" };
      }
      if (style && !["blog_agent_image", "blog_agent_gif", "blog_agent_image_edit"].includes(input.featureKey) && ["IMAGES_GENERATIONS", "CHAT_PROMPT"].includes(style)) {
        return { kind: "invalid", message: "文本功能不支持图片专用接口风格" };
      }
      if (style && input.featureKey === "recitation_asr" && style !== "DASHSCOPE_ASR") {
        return { kind: "invalid", message: "背诵音转文功能只支持 DASHSCOPE_ASR 接口风格" };
      }
      if (style && input.featureKey !== "recitation_asr" && style === "DASHSCOPE_ASR") {
        return { kind: "invalid", message: "DASHSCOPE_ASR 仅用于背诵音转文功能" };
      }
    }

    const slots = [
      { name: "primary", providerId: input.primaryProviderId, model: input.primaryModel, style: input.primaryApiStyle },
      { name: "fallback", providerId: input.fallbackProviderId, model: input.fallbackModel, style: input.fallbackApiStyle },
    ];
    for (const slot of slots) {
      const hasProvider = slot.providerId !== null;
      if (hasProvider !== Boolean(slot.model) || hasProvider !== Boolean(slot.style)) {
        return { kind: "invalid", message: `${input.featureKey} 的 ${slot.name} 供应商、模型与接口风格必须同时填写` };
      }
      if (hasProvider && !await this.configs.hasEnabledProvider(slot.providerId as number)) {
        return { kind: "invalid", message: `${slot.name} 供应商不存在或已停用` };
      }
    }
    if (input.primaryProviderId !== null && input.primaryProviderId === input.fallbackProviderId
      && input.primaryModel === input.fallbackModel) {
      return {
        kind: "invalid",
        message: "主模型与兜底模型不能相同（同供应商+同模型时兜底无意义，请配置其他供应商或模型）",
      };
    }
    if (!input.enabled && slots.some((slot) => slot.providerId !== null || slot.model || slot.style)) {
      return { kind: "invalid", message: "功能配置未启用时请清空模型槽位，或先启用该配置" };
    }

    let normalizedSelectable: SelectableChatModelConfig[] | null = null;
    let effectiveInput = input;
    if (input.featureKey === "agent" && Array.isArray(input.selectableModels) && input.selectableModels.length > 0) {
      if (!input.enabled) {
        return { kind: "invalid", message: "功能配置未启用时请清空模型槽位，或先启用该配置" };
      }
      if (input.selectableModels.length > 20) {
        return { kind: "invalid", message: "AI 对话可选模型最多配置 20 个" };
      }
      const seenModels = new Set<string>();
      const cleaned: SelectableChatModelConfig[] = [];
      for (const item of input.selectableModels) {
        const model = item.model?.trim() || "";
        if (!model || model.length > 100) {
          return { kind: "invalid", message: "可选模型名称不能为空且不能超过 100 个字符" };
        }
        const key = model.toLowerCase();
        if (seenModels.has(key)) {
          return { kind: "invalid", message: "可选模型列表中不能包含重复模型" };
        }
        seenModels.add(key);
        if (!item.primaryProviderId || !await this.configs.hasEnabledProvider(item.primaryProviderId)) {
          return { kind: "invalid", message: "第一供应商不存在或已停用" };
        }
        if (!CHAT_API_STYLES.includes(item.primaryApiStyle)) {
          return { kind: "invalid", message: "AI 对话模型接口风格必须为 RESPONSES 或 CHAT_COMPLETIONS" };
        }
        const fallbackProviderId = item.fallbackProviderId ?? null;
        const fallbackApiStyle = item.fallbackApiStyle?.trim() || null;
        if (fallbackProviderId !== null) {
          if (fallbackProviderId === item.primaryProviderId) {
            return { kind: "invalid", message: "同一模型的第一供应商与第二供应商不能相同" };
          }
          if (!await this.configs.hasEnabledProvider(fallbackProviderId)) {
            return { kind: "invalid", message: "第二供应商不存在或已停用" };
          }
          if (!fallbackApiStyle || !CHAT_API_STYLES.includes(fallbackApiStyle)) {
            return { kind: "invalid", message: "AI 对话模型接口风格必须为 RESPONSES 或 CHAT_COMPLETIONS" };
          }
        }
        cleaned.push({
        reasoningEfforts: item.reasoningEfforts,
          model,
          label: item.label?.trim() ? item.label.trim().slice(0, 60) : model,
          isDefault: Boolean(item.isDefault),
          primaryProviderId: item.primaryProviderId,
          primaryApiStyle: item.primaryApiStyle,
          fallbackProviderId,
          fallbackApiStyle: fallbackProviderId !== null ? fallbackApiStyle : null,
        });
      }
      let defaultIndex = cleaned.findIndex((entry) => entry.isDefault);
      if (defaultIndex < 0) defaultIndex = 0;
      normalizedSelectable = cleaned.map((entry, idx) => ({
        ...entry,
        isDefault: idx === defaultIndex,
      }));
      const defaultEntry = normalizedSelectable[defaultIndex]!;
      effectiveInput = {
        ...input,
        primaryProviderId: defaultEntry.primaryProviderId,
        primaryModel: defaultEntry.model,
        primaryApiStyle: defaultEntry.primaryApiStyle,
        fallbackProviderId: defaultEntry.fallbackProviderId ?? null,
        fallbackModel: defaultEntry.fallbackProviderId ? defaultEntry.model : null,
        fallbackApiStyle: defaultEntry.fallbackApiStyle ?? null,
        selectableModels: normalizedSelectable,
      };
    }

    await this.configs.saveFeatureConfig(effectiveInput);
    const config = await this.configs.findFeatureConfig(input.featureKey);
    return config
      ? { kind: "saved", config }
      : { kind: "invalid", message: "功能模型配置保存失败" };
  }
}
