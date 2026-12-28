import { isEffort, type ReasoningMode } from "./reasoning.js";
import { resolveRuntimeSettings } from "@dinqor/worker-runtime/settings";
import { createAgentRunGraph } from "./agent-run-graph.js";
import type { AgentEnvironment } from "./interfaces/agent-environment.js";
import { createAgentRunDispatcher } from "./agent-run-dispatcher.js";
import type { AgentApprovalMessage, AgentRunMessage, AgentTurnMessage } from "./agent-run-dispatcher.js";
import type { AgentEventSink } from "./services/agent-run-service.js";
import type { AgentLanguagePreferences } from "./services/response-language.js";
import type { WorkerExecutionContextLike } from "@dinqor/worker-runtime";

export interface AgentRunQueueMessageLike {
  body: unknown;
  attempts?: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface AgentRunQueueBatchLike {
  queue: string;
  messages: AgentRunQueueMessageLike[];
}

/**
 * The slice of the run/approval services the consumer needs. Kept structural so the batch
 * logic can be exercised without building the whole service graph.
 */
export interface AgentRunExecutor {
  claimRunLease(userId: number, conversationId: number, runVersion: number, owner: string): Promise<boolean>;
  releaseRunLease(userId: number, conversationId: number, runVersion: number, owner: string): Promise<void>;
  executeTurn(
    userId: number,
    conversationId: number,
    runVersion: number,
    onEvent: AgentEventSink,
    deepThinking?: ReasoningMode,
    abortController?: AbortController,
    language?: AgentLanguagePreferences,
    scheduleBackground?: (task: Promise<unknown>) => void,
    resume?: undefined,
    leaseOwner?: string,
    allowHandoff?: boolean,
  ): Promise<{ ok: boolean; awaitingApproval?: boolean; handoff?: boolean }>;
}

/** Resumes an already-decided approval and owns the invocation lease around it. */
export interface AgentApprovalExecutor {
  executeApprovedDecision(userId: number, conversationId: number, approvalId: number, owner: string): Promise<void>;
  releaseApprovedExecution(userId: number, conversationId: number, approvalId: number, owner: string): Promise<void>;
}

const discardEvent: AgentEventSink = () => {};

const positiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function readAgentRunMessage(body: unknown): AgentRunMessage | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const value = body as Record<string, unknown>;
  if (!positiveInteger(value.userId) || !positiveInteger(value.conversationId)) return null;
  if (value.kind === "approval") {
    if (!positiveInteger(value.approvalId)) return null;
    return {
      kind: "approval",
      userId: value.userId,
      conversationId: value.conversationId,
      approvalId: value.approvalId,
    };
  }
  if (value.kind !== undefined && value.kind !== "turn") return null;
  if (!positiveInteger(value.runVersion) || (typeof value.deepThinking !== "boolean" && !isEffort(value.deepThinking))) return null;
  const language = value.language && typeof value.language === "object" && !Array.isArray(value.language)
    ? value.language as AgentLanguagePreferences : {};
  const turn: AgentTurnMessage = {
    userId: value.userId,
    conversationId: value.conversationId,
    runVersion: value.runVersion,
    deepThinking: value.deepThinking,
    language,
  };
  return turn;
}

/**
 * Executes one delivered batch. The queue delivers at least once, so the first step of every
 * message is an atomic lease claim: a duplicate delivery loses the claim and is acknowledged
 * without running anything. A delivery that throws gives the lease back so its retry can run.
 */
export async function runAgentRunBatch(
  batch: AgentRunQueueBatchLike,
  services: { runs: AgentRunExecutor; approvals: AgentApprovalExecutor; enqueue?: (turn: AgentTurnMessage) => Promise<boolean> },
  context: WorkerExecutionContextLike,
): Promise<void> {
  for (const message of batch.messages) {
    const work = readAgentRunMessage(message.body);
    if (!work) {
      console.error("agent.queue.invalid-message", { body: message.body });
      message.ack();
      continue;
    }
    const owner = crypto.randomUUID();
    try {
      if (work.kind === "approval") await runApproval(work, services.approvals, owner);
      else await runTurn(work, services.runs, context, owner, services.enqueue);
      message.ack();
    } catch (error) {
      console.error("agent.queue.failed", {
        kind: work.kind ?? "turn",
        userId: work.userId,
        conversationId: work.conversationId,
        attempts: message.attempts,
        errorName: error instanceof Error ? error.name : "UnknownError",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      try { await releaseLease(work, services, owner); }
      catch { /* The lease expires with the run; stale recovery still closes it. */ }
      message.retry();
    }
  }
}

async function runTurn(
  work: AgentTurnMessage,
  runs: AgentRunExecutor,
  context: WorkerExecutionContextLike,
  owner: string,
  enqueue?: (turn: AgentTurnMessage) => Promise<boolean>,
): Promise<void> {
  if (!await runs.claimRunLease(work.userId, work.conversationId, work.runVersion, owner)) {
    console.warn("agent.queue.skipped", { ...work, reason: "leased" });
    return;
  }
  const startedAt = Date.now();
  const result = await runs.executeTurn(
    work.userId, work.conversationId, work.runVersion, discardEvent,
    work.deepThinking, undefined, work.language,
    (task) => context.waitUntil(task), undefined, owner, Boolean(enqueue),
  );
  if (result.handoff && result.ok && !result.awaitingApproval) {
    // Only release this delivery's fence; a failed publish retries the original message.
    await runs.releaseRunLease(work.userId, work.conversationId, work.runVersion, owner);
    if (!enqueue || !await enqueue(work)) throw new Error("Agent continuation was not accepted");
  }
  console.info("agent.queue.executed", {
    ...work,
    ok: result.ok,
    awaitingApproval: result.awaitingApproval === true,
    durationMs: Date.now() - startedAt,
  });
}

async function runApproval(
  work: AgentApprovalMessage,
  approvals: AgentApprovalExecutor,
  owner: string,
): Promise<void> {
  const startedAt = Date.now();
  await approvals.executeApprovedDecision(work.userId, work.conversationId, work.approvalId, owner);
  console.info("agent.queue.approval-executed", {
    userId: work.userId,
    conversationId: work.conversationId,
    approvalId: work.approvalId,
    durationMs: Date.now() - startedAt,
  });
}

async function releaseLease(
  work: AgentRunMessage,
  services: { runs: AgentRunExecutor; approvals: AgentApprovalExecutor },
  owner: string,
): Promise<void> {
  if (work.kind === "approval") {
    await services.approvals.releaseApprovedExecution(work.userId, work.conversationId, work.approvalId, owner);
    return;
  }
  await services.runs.releaseRunLease(work.userId, work.conversationId, work.runVersion, owner);
}

/**
 * Queue consumer entry point: resolves settings, builds the run graph and hands the batch to
 * the executors. A settings failure retries the whole batch instead of acknowledging work away.
 */
export async function consumeAgentRuns(
  batch: AgentRunQueueBatchLike,
  env: AgentEnvironment,
  context: WorkerExecutionContextLike,
): Promise<void> {
  let resolved: AgentEnvironment;
  try {
    resolved = await resolveRuntimeSettings(env, "agent");
  } catch (error) {
    console.error("agent.queue.settings-unavailable", {
      errorMessage: error instanceof Error ? error.message : String(error),
      messages: batch.messages.length,
    });
    for (const message of batch.messages) message.retry();
    return;
  }
  const graph = createAgentRunGraph(resolved);
  const dispatcher = createAgentRunDispatcher(resolved);
  await runAgentRunBatch(batch, { runs: graph.runService, approvals: graph.approvalService,
    enqueue: dispatcher.mode === "queue" ? dispatcher.enqueue : undefined }, context);
}
