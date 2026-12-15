/** Persists per-user Agent feature preferences owned by the Agent service. */
export interface AgentUserPreferencesRepository {
  isMiniappChatEnabled(userId: number): Promise<boolean>;
  setMiniappChatEnabled(userId: number, enabled: boolean): Promise<boolean>;
}
