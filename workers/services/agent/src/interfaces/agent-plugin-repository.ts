export type AgentPluginInstallStatus = "INSTALLED" | "UNINSTALLED";

export interface AgentPluginInstallRecord {
  id: number;
  userId: number;
  pluginKey: string;
  status: AgentPluginInstallStatus;
  /** JSON array of capability keys the user granted. */
  capabilitiesJson: string;
  createdAt: string;
  updatedAt: string;
}

/** Persistence port for per-user plugin installs; every call is scoped by the owning user. */
export interface AgentPluginRepository {
  list(userId: number): Promise<AgentPluginInstallRecord[]>;
  upsert(
    userId: number,
    pluginKey: string,
    status: AgentPluginInstallStatus,
    capabilitiesJson: string,
  ): Promise<AgentPluginInstallRecord | null>;
}
