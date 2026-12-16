import type { AgentApprovalMode } from "../services/agent-approval-policy.js";

/** Persists per-user Agent feature preferences owned by the Agent service. */
export interface AgentUserPreferencesRepository {
  isMiniappChatEnabled(userId: number): Promise<boolean>;
  setMiniappChatEnabled(userId: number, enabled: boolean): Promise<boolean>;
  getApprovalMode?(userId: number): Promise<AgentApprovalMode>;
  setApprovalMode?(userId: number, mode: AgentApprovalMode): Promise<AgentApprovalMode>;
}
