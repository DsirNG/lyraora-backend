import type { AgentEnvironment } from "../interfaces/agent-environment.js";
import type { AgentUserPreferencesRepository } from "../interfaces/agent-user-preferences-repository.js";

export interface AgentConfigSnapshot {
  chatEnabled: boolean;
  webChatEnabled: boolean;
  miniappChatEnabled: boolean;
  miniappChatAdminEnabled: boolean;
  userMiniappChatEnabled: boolean;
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
  ) {}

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
    const userMiniappChatEnabled = userId !== null
      ? await this.preferences.isMiniappChatEnabled(userId)
      : false;
    return {
      chatEnabled: webChatEnabled,
      webChatEnabled,
      miniappChatEnabled: miniappChatAdminEnabled && userMiniappChatEnabled,
      miniappChatAdminEnabled,
      userMiniappChatEnabled,
    };
  }

  async updateMiniappChatPreference(userId: number, enabled: boolean): Promise<AgentConfigSnapshot> {
    const miniappChatAdminEnabled = this.isMiniappChatAdminEnabled();
    if (!miniappChatAdminEnabled) {
      throw new MiniappChatDisabledByAdminError();
    }
    const saved = await this.preferences.setMiniappChatEnabled(userId, enabled);
    const webChatEnabled = this.isWebChatEnabled();
    return {
      chatEnabled: webChatEnabled,
      webChatEnabled,
      miniappChatEnabled: miniappChatAdminEnabled && saved,
      miniappChatAdminEnabled,
      userMiniappChatEnabled: saved,
    };
  }
}
