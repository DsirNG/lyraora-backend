import { type ReasoningMode } from "./reasoning.js";
import type { AgentEnvironment } from "./interfaces/agent-environment.js";
import type { AgentLanguagePreferences } from "./services/response-language.js";

/**
 * One unit of work handed to the run queue.
 *
 * `turn` starts a claimed conversation turn. `approval` resumes a decided tool
 * approval: the decision is already durable, so the message only carries its id.
 */
export interface AgentTurnMessage {
  /** Absent on messages written before the approval kind existed; treated as a turn. */
  kind?: "turn";
  userId: number;
  conversationId: number;
  runVersion: number;
  deepThinking: ReasoningMode;
  language: AgentLanguagePreferences;
}

export interface AgentApprovalMessage {
  kind: "approval";
  userId: number;
  conversationId: number;
  approvalId: number;
}

export type AgentRunMessage = AgentTurnMessage | AgentApprovalMessage;

export interface AgentRunDispatcher {
  readonly mode: "inline" | "queue";
  /** Returns true when the work was handed to the queue and must not also run inline. */
  enqueue(message: AgentRunMessage): Promise<boolean>;
}

const inline: AgentRunDispatcher = { mode: "inline", enqueue: async () => false };

/**
 * Resolves how background work runs. A bound producer means queue execution unless
 * `AGENT_RUN_TRANSPORT=inline` asks for the old behaviour, so a missing variable can never
 * silently send long work back into the request lifetime.
 */
export function createAgentRunDispatcher(env: AgentEnvironment): AgentRunDispatcher {
  const producer = env.AGENT_RUNS;
  const requested = (env.AGENT_RUN_TRANSPORT ?? "").trim().toLowerCase();
  if (!producer || requested === "inline") return inline;
  return {
    mode: "queue",
    enqueue: async (message) => { await producer.send(message); return true; },
  };
}
