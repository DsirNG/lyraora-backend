import { supportsUltra } from "../reasoning.js";
import type { AgentEnvironment } from "../interfaces/agent-environment.js";
import type { AgentAvailableModel, AgentModelGateway } from "../interfaces/agent-model-gateway.js";
import type { AgentUserPreferencesRepository } from "../interfaces/agent-user-preferences-repository.js";
import type { AgentApprovalMode } from "./agent-approval-policy.js";

export interface AgentConfigSnapshot {
  chatEnabled: boolean;
  webChatEnabled: boolean;
  miniappChatEnabled: boolean;
  miniappChatAdminEnabled: boolean;
  userMiniappChatEnabled: boolean;
  approvalMode: AgentApprovalMode;
  availableModels?: AgentAvailableModel[];
  defaultModel?: string | null;
}

export class MiniappChatDisabledByAdminError extends Error {
  constructor() {
    super("管理员已关闭小程序对话功能");
    this.name = "MiniappChatDisabledByAdminError";
  }
}

/** Resolves effective Agent chat flags by combining admin master switches with per-user preferences. */
export class AgentConfigService {
  constructor(
    private readonly env: Pick<AgentEnvironment, "AGENT_CHAT_ENABLED" | "AGENT_MINIAPP_CHAT_ENABLED">,
    private readonly preferences: AgentUserPreferencesRepository,
    private readonly modelGateway?: AgentModelGateway,
  ) {}

  private async resolveModelCatalog(): Promise<{ availableModels: AgentAvailableModel[]; defaultModel: string | null }> {
    if (!this.modelGateway) return { availableModels: [], defaultModel: null };
    try {
      const gateway = await this.modelGateway.candidates();
      const availableModels = (gateway.availableModels ?? []).map(item =>
        supportsUltra(item) ? { ...item, supportsUltra: true } : item);
      const defaultModel = gateway.defaultModel
        ?? availableModels.find((item) => item.isDefault)?.model
        ?? availableModels[0]?.model
        ?? null;
      return { availableModels, defaultModel };
    } catch {
      return { availableModels: [], defaultModel: null };
    }
  }

  private isWebChatEnabled(): boolean {
    return this.env.AGENT_CHAT_ENABLED === "true";
  }

  /** Admin master switch defaults to enabled unless explicitly set to "false". */
  private isMiniappChatAdminEnabled(): boolean {
    return this.env.AGENT_MINIAPP_CHAT_ENABLED !== "false";
  }

  async getConfig(userId: number | null): Promise<AgentConfigSnapshot> {
    const webChatEnabled = this.isWebChatEnabled();
    const miniappChatAdminEnabled = this.isMiniappChatAdminEnabled();
    const [userMiniappChatEnabled, approvalMode, models] = await Promise.all([
      userId !== null ? this.preferences.isMiniappChatEnabled(userId) : Promise.resolve(false),
      userId !== null && this.preferences.getApprovalMode
        ? this.preferences.getApprovalMode(userId)
        : Promise.resolve<AgentApprovalMode>("ask"),
      this.resolveModelCatalog(),
    ]);
    return {
      chatEnabled: webChatEnabled,
      webChatEnabled,
      miniappChatEnabled: miniappChatAdminEnabled && userMiniappChatEnabled,
      miniappChatAdminEnabled,
      userMiniappChatEnabled,
      approvalMode,
      ...models,
    };
  }

  async updateMiniappChatPreference(userId: number, enabled: boolean): Promise<AgentConfigSnapshot> {
    const miniappChatAdminEnabled = this.isMiniappChatAdminEnabled();
    if (!miniappChatAdminEnabled) {
      throw new MiniappChatDisabledByAdminError();
    }
    const saved = await this.preferences.setMiniappChatEnabled(userId, enabled);
    const approvalMode: AgentApprovalMode = this.preferences.getApprovalMode
      ? await this.preferences.getApprovalMode(userId)
      : "ask";
    const webChatEnabled = this.isWebChatEnabled();
    return {
      chatEnabled: webChatEnabled,
      webChatEnabled,
      miniappChatEnabled: miniappChatAdminEnabled && saved,
      miniappChatAdminEnabled,
      userMiniappChatEnabled: saved,
      approvalMode,
    };
  }

  async updateApprovalModePreference(userId: number, mode: AgentApprovalMode): Promise<AgentConfigSnapshot> {
    const savedMode = this.preferences.setApprovalMode
      ? await this.preferences.setApprovalMode(userId, mode)
      : mode;
    const webChatEnabled = this.isWebChatEnabled();
    const miniappChatAdminEnabled = this.isMiniappChatAdminEnabled();
    const userMiniappChatEnabled = await this.preferences.isMiniappChatEnabled(userId);
    return {
      chatEnabled: webChatEnabled,
      webChatEnabled,
      miniappChatEnabled: miniappChatAdminEnabled && userMiniappChatEnabled,
      miniappChatAdminEnabled,
      userMiniappChatEnabled,
      approvalMode: savedMode,
    };
  }
}
