import type { AgentConversationRecord } from "./agent-run-repository.js";

export interface AgentMessageRecord {
  id: number;
  conversationId: number;
  runVersion: number | null;
  role: string;
  kind: string;
  toolName: string | null;
  invocationId: string | null;
  content: string;
  attachmentsJson: string | null;
  createdAt: string;
}

/** Durable tool outputs used by the owner's workspace; never included in shared views. */
export interface AgentWorkspaceResult {
  id: number;
  runVersion: number;
  dataContent: string;
  eventType?: string;
  createdAt?: string;
}

export interface AgentConversationListPage {
  items: Array<AgentConversationRecord & { unread: boolean }>;
  page: number;
  size: number;
  hasMore: boolean;
}

export interface AgentConversationRepository {
  rename(userId: number, conversationId: number, title: string): Promise<AgentConversationRecord | null>;
  fork(userId: number, conversationId: number, messageId: number, key: string, title: string): Promise<AgentConversationRecord | null>;
  rewind?(userId: number, conversationId: number, messageId: number): Promise<"ok" | "not_found" | "running" | "conflict">;
  listProjects(userId: number, offset: number): Promise<{id:number;name:string}[]>;
  createProject(userId: number, name: string): Promise<{id:number;name:string} | null>;
  moveProject(userId: number, id: number, from: number | null, to: number | null): Promise<boolean>;
  createConversation(userId: number, title: string, projectId?: number, requestId?: string): Promise<AgentConversationRecord | null>;
  listConversations(
    userId: number,
    limit: number,
    offset: number,
    search: string | null,
    projectId?: number,
  ): Promise<AgentConversationRecord[]>;
  findOwnedConversation(userId: number, conversationId: number): Promise<AgentConversationRecord | null>;
  conversationExists(conversationId: number): Promise<boolean>;
  listWorkspaceResults(conversationId: number, userId?: number): Promise<AgentWorkspaceResult[]>;
  listMessages(conversationId: number, userId?: number): Promise<AgentMessageRecord[]>;
  findSharedConversation(shareToken: string): Promise<AgentConversationRecord | null>;
  updateReadTime(userId: number, conversationId: number, value: string): Promise<AgentConversationRecord | null>;
  updatePinned(userId: number, conversationId: number, pinned: boolean): Promise<AgentConversationRecord | null>;
  enableShare(userId: number, conversationId: number, candidate: string): Promise<string | null | undefined>;
  disableShare(userId: number, conversationId: number): Promise<boolean>;
}
