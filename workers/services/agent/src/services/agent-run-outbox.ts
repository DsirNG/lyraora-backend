import type { AgentRunDispatcher } from "../agent-run-dispatcher.js";
import type { AgentTurnRepository } from "../interfaces/agent-run-repository.js";

/** Recover only persisted dispatches. Execution and its managed settings belong to the consumer. */
export async function redispatchPending(repository: AgentTurnRepository, dispatcher: AgentRunDispatcher): Promise<void> {
  if (dispatcher.mode !== "queue") return;
  const pending = [
    ...await repository.pendingDispatches?.() ?? [],
    ...await repository.pendingApprovalDispatches?.() ?? [],
  ];
  for (const work of pending) {
    try {
      if (await dispatcher.enqueue(work) && work.kind !== "approval") await repository.markDispatched?.(work.conversationId, work.runVersion);
    } catch {
      console.warn("agent.run.dispatch-pending", { conversationId: work.conversationId, kind: work.kind ?? "turn" });
    }
  }
}
