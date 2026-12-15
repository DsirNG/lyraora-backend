export interface AgentMemoryRow {
  id: number;
  userId: number;
  memoryKey: string;
  kind: string;
  content: string;
  tags?: string;
  sourceConversationId: number | null;
  hitCount: number;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentMemoryWrite {
  /** Automatic inference is branch-local and fenced by the source user message. */
  sourceRunVersion?: number;
  userId: number;
  memoryKey: string;
  kind: string;
  content: string;
  tags?: string;
  sourceConversationId: number | null;
}

export interface AgentMemoryRepository {
  upsert(input: AgentMemoryWrite): Promise<AgentMemoryRow | null>;
  delete(userId: number, memoryKey: string, conversationId?: number): Promise<boolean>;
  list(userId: number, limit: number, conversationId?: number): Promise<AgentMemoryRow[]>;
  markRecalled(userId: number, ids: number[], usedAt: string): Promise<void>;
}
