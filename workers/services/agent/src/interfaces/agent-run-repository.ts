/** Metadata only. Content remains behind the owning service and its version checks. */
export interface ArtifactReference {
  messageId: number;
  kind: "storybook" | "model_3d" | "gallery" | "document" | "presentation" | "code";
  version: number;
  editableBy: string[];
  document?: { format:string; attachmentId:number };
}

import type { AgentTurnCharge } from "./agent-billing-port.js";
export interface AgentConversationRecord {
  projectId?: number | null;
  id: number;
  userId: number;
  title: string;
  status: string;
  errorMessage: string | null;
  runVersion: number;
  clientTurnId?: string | null;
  cancelRequested: number;
  planJson: string | null;
  shareToken: string | null;
  isPinned: number;
  lastReadAt: string | null;
  lastCompletedAt: string | null;
  /** UTC start time of the current or most recently started run. */
  runStartedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentRunMessage {
  invocationId?: string | null;
  runVersion?: number;
  createdAt?: string;
  id: number;
  role: "user" | "assistant";
  kind?: string;
  content: string;
  attachmentsJson: string | null;
}

export interface AgentRunEvent {
  id: number;
  eventType: string;
  dataContent: string;
  createdAt?: string;
}

export type AgentSpecialMessageKind = "quiz" | "artifact" | "thought" | "commentary" | "reflection" | "compaction";

export interface AgentToolInvocationStartInput {
  conversationId: number;
  runVersion: number;
  invocationId: string;
  toolName: string;
  argumentsJson: string;
  startedAt?: string;
  resumePresentation?: boolean;
  parentInvocationId?: string;
}

export interface AgentToolInvocationFinishInput {
  conversationId: number;
  runVersion: number;
  invocationId: string;
  toolName?: string;
  argumentsJson?: string;
  status: "SUCCEEDED" | "FAILED" | "CANCELLED" | "UNKNOWN";
  resultJson?: string | null;
  errorMessage?: string | null;
}

export interface AgentTurnClaim {
  editMessageId?: number;
  clientTurnId?: string;
  expectedVersion?: number;
  dispatch?: Pick<import("../agent-run-dispatcher.js").AgentTurnMessage, "deepThinking" | "language">;
}

export interface AgentActionReceipt {
  progressShown?: number;
  /** The planned identity remains the parent's; settlement always targets the actual attempt. */
  invocationId: string;
  attemptId?: string | null;
  tool: string;
  status: string;
  resultJson: string | null;
}

export interface AgentTurnRepository {
  recordModelCharge?(charge: AgentTurnCharge, snapshot?: { conversationId: number; json: string }): Promise<boolean>;
  contextSnapshot?(userId: number, conversationId: number): Promise<{ lastId: number; usage: string | null } | null>;
  compactIdle?(userId: number, conversationId: number, version: number, lastId: number, summary: string): Promise<boolean>;
  recallHistory?(userId: number, conversationId: number, version: number, query: string, limit: number):
    Promise<{ id: number; role: string; excerpt: string }[]>;
  pendingModelCharges?(): Promise<AgentTurnCharge[]>;
  ackModelCharge?(modelCallId: string): Promise<void>;
  withLease?(owner: string): AgentTurnRepository;
  recoveryState?(conversationId: number, runVersion: number): Promise<{
    batch: string | null;
    receipts: AgentActionReceipt[];
    started: boolean;
    generation: number;
    turnCreatedAt?: string | null;
    dispatchedAt?: string | null;
  } | null>;
  ownedUserMessages?(
    userId: number,
    conversationId: number,
    maxRunVersion: number,
    limit?: number,
  ): Promise<Array<{ runVersion: number; content: string; createdAt?: string }>>;
  pendingApprovalDispatches?(): Promise<import("../agent-run-dispatcher.js").AgentApprovalMessage[]>;
  pendingDispatches?(): Promise<import("../agent-run-dispatcher.js").AgentTurnMessage[]>;
  markDispatched?(conversationId: number, runVersion: number): Promise<void>;
  findOwnedConversation(userId: number, conversationId: number): Promise<AgentConversationRecord | null>;
  steerTurn?(userId: number, conversationId: number, runVersion: number, key: string, content: string): Promise<number | null>;
  steeringVersion?(userId: number, conversationId: number, runVersion: number): Promise<number>;
  claimTurn(userId: number, conversationId: number, content: string, attachments: unknown[], options?: AgentTurnClaim): Promise<number | null>;
  saveToolBatch?(userId: number, conversationId: number, runVersion: number, checkpoint: string): Promise<boolean>;
  loadToolBatch?(userId: number, conversationId: number, runVersion: number): Promise<string | null>;
  findClientTurn?(conversationId: number, clientTurnId: string): Promise<number | null>;
  activeBlogRuns?(conversationId: number, runVersion: number): Promise<string[]>;
  activeArtifact?(userId:number, conversationId:number):Promise<ArtifactReference | undefined>;
  recentToolNames?(userId:number, conversationId:number, runVersion:number):Promise<string[]>;
  latestStorybook?(userId:number, conversationId:number):Promise<{base:number;content:string}|undefined>;
  latestModel?(userId:number, conversationId:number):Promise<string | undefined>;
  recentMessages(conversationId: number, limit?: number): Promise<AgentRunMessage[]>;
  previousImageReceipts?(userId:number,conversationId:number,runVersion:number):Promise<{tool:string;prompt:string;assetId:number}[]>;
  interruptedPresentationRead?(userId:number,conversationId:number,runVersion:number):Promise<{id:string;version:number} | undefined>;
  previousDelivery?(userId:number,conversationId:number,runVersion:number):Promise<import("../services/agent-delivery-review.js").DeliverySnapshot | undefined>;
  /** Run numbers come from the event rows, never from tool-controlled payloads. */
  recentToolSnapshot?(conversationId: number): Promise<{ results: unknown[]; resultRuns?: number[]; latestRun?: number }>;
  recentToolResults?(conversationId: number): Promise<unknown[]>;
  appendEvent(conversationId: number, runVersion: number, eventType: string, data: unknown): Promise<number>;
  appendCommentary?(userId: number, conversationId: number, runVersion: number, data: unknown): Promise<number>;
  recentCommentary?(userId: number, conversationId: number, runVersion: number): Promise<{content: string; createdAt: string}[]>;
  /** False means the run is no longer active or this execution identity already exists. */
  claimSandboxUpload?(userId:number,conversationId:number,runVersion:number,invocationId:string):Promise<boolean>;
  startToolInvocation(input: AgentToolInvocationStartInput): Promise<boolean>;
  finishToolInvocation(input: AgentToolInvocationFinishInput): Promise<void>;
  saveSpecialMessage(
    userId: number,
    conversationId: number,
    runVersion: number,
    kind: AgentSpecialMessageKind,
    content: unknown,
  ): Promise<void>;
  finishTurn(userId: number, conversationId: number, runVersion: number, answer: string, steeringVersion?: number, meta?: Record<string, unknown>): Promise<{ completeEventId: number }>;
  failTurn(userId: number, conversationId: number, runVersion: number, message: string): Promise<number>;
  requestCancellation?(userId: number, conversationId: number, runVersion: number): Promise<boolean>;
  /** Refreshes updated_at while the turn orchestrator is actively reasoning or streaming so watchdogs do not reclaim live turns. */
  touchTurnLease?(userId: number, conversationId: number, runVersion: number): Promise<void>;
  /** Takes exclusive ownership of one run version before a queued executor starts it; false means another executor owns it. */
  claimRunLease?(userId: number, conversationId: number, runVersion: number, owner?: string): Promise<boolean>;
  /** Returns the lease after a failed attempt so a queue retry can claim the same run version again. */
  releaseRunLease?(userId: number, conversationId: number, runVersion: number, owner?: string): Promise<void>;
  cancelTurn(userId: number, conversationId: number, expectedRunVersion?: number): Promise<AgentConversationRecord | null>;
  isCancellationRequested(userId: number, conversationId: number, runVersion: number, observeSteering?: (revision: number) => void): Promise<boolean>;
  ownedEventPage?(userId: number, conversationId: number, runVersion: number, cursor: number): Promise<{events: AgentRunEvent[]; running: boolean}>;
  listEventsAfter(conversationId: number, runVersion: number, afterEventId: number): Promise<AgentRunEvent[]>;
}
