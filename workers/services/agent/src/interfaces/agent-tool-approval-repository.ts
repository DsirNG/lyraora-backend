export interface PendingAgentApprovalInput {
  leaseOwner?: string;
  userId: number;
  conversationId: number;
  runVersion: number;
  invocationId: string;
  toolName: string;
  argumentsJson: string;
  requestFingerprint: string;
  summaryJson: string;
}

export interface AgentApprovalRecord {
  id: number;
  userId: number;
  conversationId: number;
  runVersion: number;
  invocationId: string;
  toolName: string;
  requestFingerprint: string;
  summaryJson: string;
  status: "PENDING" | "APPROVED" | "REJECTED";
  decisionReason: string | null;
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
  invocationStatus?: string;
}

export interface AgentApprovalDecision {
  kind: "decided" | "not_found" | "conflict";
  approval?: AgentApprovalRecord;
  argumentsJson?: string;
  eventId?: number;
}

/** An approved invocation that has not produced a result yet, resumable from D1 alone. */
export interface AgentApprovedExecution {
  approval: AgentApprovalRecord;
  argumentsJson: string;
}

/** Owns the durable tool invocation and immutable human approval state in Agent D1. */
export interface AgentToolApprovalRepository {
  createPendingApproval(input: PendingAgentApprovalInput): Promise<{ approval: AgentApprovalRecord; eventId: number } | null>;
  listApprovals(userId: number, conversationId: number): Promise<AgentApprovalRecord[] | null>;
  decideApproval(
    userId: number,
    conversationId: number,
    approvalId: number,
    approved: boolean,
    reason: string | null,
  ): Promise<AgentApprovalDecision>;
  completeInvocation(
    userId: number,
    conversationId: number,
    runVersion: number,
    invocationId: string,
    result: unknown,
    outcome?: "SUCCEEDED" | "UNKNOWN",
  ): Promise<number>;
  failInvocation(
    userId: number,
    conversationId: number,
    runVersion: number,
    invocationId: string,
    message: string,
    unknownOutcome: boolean,
  ): Promise<number>;
  /** Loads an approved invocation that is still awaiting its result. */
  findApprovedExecution?(userId: number, conversationId: number, approvalId: number): Promise<AgentApprovedExecution | null>;
  /** Claims the single executor slot for one approved invocation; false means it already ran or is running elsewhere. */
  claimApprovedExecution?(userId: number, conversationId: number, approvalId: number, owner?: string): Promise<boolean>;
  /** Gives the slot back after a failed attempt so a queue retry can claim it again. */
  releaseApprovedExecution?(userId: number, conversationId: number, approvalId: number, owner?: string): Promise<void>;
}

