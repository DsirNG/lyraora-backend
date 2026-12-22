export interface AgentContentQueryResult {
  data: Record<string, unknown>;
  answer: string;
}

export class AgentContentContractError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface AgentPostSummary {
  id: number;
  title: string;
  status: string;
  hasCover: boolean;
}

export interface AgentContentToolsPort {
  categories(userId: number): Promise<Array<{ id: string; name: string }>>;
  queryPosts(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult>;
  getBlogPost?(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult>;
  getPostSummary?(userId: number, postId: number): Promise<AgentPostSummary | null>;
  queryMediaAssets?(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult>;
  queryPlans(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult>;
  queryPlanSeries(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult>;
  queryEmailReminders(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult>;
  queryUnsyncedPosts(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult>;
  queryPlatformConnections?(userId: number): Promise<AgentContentQueryResult>;
  queryHotTopics?(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult>;
  saveHotTopic?(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult>;
  createBlogDraft(userId: number, args: Record<string, unknown>, requestId: string): Promise<AgentContentQueryResult>;
  updateBlogDraft?(userId: number, args: Record<string, unknown>, requestId?: string): Promise<AgentContentQueryResult>;
  createPlan(userId: number, args: Record<string, unknown>, requestId: string): Promise<AgentContentQueryResult>;
  createPlanSeries(userId: number, args: Record<string, unknown>, requestId: string): Promise<AgentContentQueryResult>;
  updatePlanSeries(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult>;
  activatePlanSeries(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult>;
  retryPlanSeries(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult>;
  updatePlan(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult>;
  sendEmail(userId: number, args: Record<string, unknown>, requestId: string): Promise<AgentContentQueryResult>;
  createEmailReminder(userId: number, args: Record<string, unknown>, requestId: string): Promise<AgentContentQueryResult>;
  updateEmailReminder(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult>;
}
