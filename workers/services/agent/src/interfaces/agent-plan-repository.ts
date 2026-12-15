export interface AgentPlanItem {
  title: string;
  status: "PENDING" | "IN_PROGRESS" | "PAUSED" | "DONE" | "DROPPED";
  note?: string;
}

export interface AgentPlanRepository {
  replace(userId: number, conversationId: number, runVersion: number, items: AgentPlanItem[], leaseOwner?: string): Promise<number | null>;
}
