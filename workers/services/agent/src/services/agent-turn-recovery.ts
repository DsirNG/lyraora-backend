import type { AgentActionReceipt, AgentTurnRepository } from "../interfaces/agent-run-repository.js";
import { DeliveryLedger, type DeliverySnapshot } from "./agent-delivery-review.js";
import { boundedToolResults } from "./agent-tool-projection.js";
import { journalIdentity, planAction, readToolBatch, type ToolBatchCheckpoint } from "./agent-tool-batch.js";

function projectedReceipt(receipt: AgentActionReceipt) {
  const { invocationId, attemptId, status, tool, resultJson } = receipt;
  let result: unknown = null;
  try { if (resultJson) result = JSON.parse(resultJson); }
  catch { result = { truncated: true }; } // Legacy journals could cut through a JSON field.
  return { invocationId: attemptId ?? invocationId, status, tool, result };
}

export type RecoveredTurn = {
  started: boolean;
  turnCreatedAt?: string | null;
  dispatchedAt?: string | null;
  deliveries?: DeliverySnapshot;
  generation?: number;
  batch?: ToolBatchCheckpoint;
  receipts?: unknown[];
  steeringVersion?: number;
  signatures?: string[];
  pendingPresentation?: Map<string, { progressShown: boolean }>;
  uncertain?: boolean;
  uncertainMessage?: string;
};

/** Never replay an ambiguous write. A checkpointed deck lookup or local progress
 * notice can finish under its original identity after the previous lease expires. */
export async function recoverQueuedTurn(repository: AgentTurnRepository, conversationId: number, runVersion: number,
    restore?: (invocationId:string,args:Record<string,unknown>,goal?:DeliverySnapshot["fileGoal"])=>Promise<Record<string,unknown>|undefined>): Promise<RecoveredTurn> {
  const state = await repository.recoveryState?.(conversationId, runVersion);
  if (!state) return { started: false };
  const turnTiming = {
    ...(state.turnCreatedAt !== undefined ? { turnCreatedAt: state.turnCreatedAt } : {}),
    ...(state.dispatchedAt !== undefined ? { dispatchedAt: state.dispatchedAt } : {}),
  };
  if (state.generation === 1 && !state.batch && !state.started && state.receipts.length === 0) {
    return { started: false, generation: 1, ...turnTiming };
  }
  const { started, receipts } = state;
  const batch = state.batch ? readToolBatch(state.batch) : undefined;
  const completed = new Set<string>();
  let uncertain = false;
  const unsettled = receipts.filter(r => r.status !== "FAILED" && r.status !== "SUCCEEDED");
  // Read the supervisor spool only for the original, still-owned action, before an
  // upload intent. No fallback to execute(), including when a read misses or expires.
  const candidate = unsettled.length === 1 ? unsettled[0] : undefined;
  if (candidate && restore && candidate.tool === "run_python" && candidate.status === "RUNNING"
      && !candidate.attemptId && candidate.resultJson === null) {
    const action = batch?.actions.find(a => a.invocationId === candidate.invocationId && a.call.name === candidate.tool);
    if (action) {
      const args = JSON.parse(action.call.arguments);
      const restored = await restore(candidate.invocationId,args,batch?.deliveries?.fileGoal).catch(()=>undefined);
      if (restored) {
        const status = restored.ok === true ? "SUCCEEDED" : "FAILED";
        const resultJson = JSON.stringify(restored);
        await repository.finishToolInvocation({conversationId,runVersion,invocationId:candidate.invocationId,status,resultJson});
        candidate.status = status;
        candidate.resultJson = resultJson;
      }
    }
  }
  const uncertainMessage = unsettled.length && unsettled.every(r => r.tool === "run_python")
    ? "Python 处理被中断，未能确认文件是否交付。请先检查本轮文件卡片；如无文件，可分批处理，每批 1 至 3 张。"
    : undefined;
  const acknowledged = new Set(batch?.acknowledgedFailures);
  const pendingPresentation = new Map<string, { progressShown: boolean }>();
  if (batch && unsettled.length && unsettled.every(r => r.status === "RUNNING" && !r.attemptId && r.resultJson === null
      && (r.tool === "get_presentation" || r.tool === "report_presentation_progress")
      && batch.actions.some(a => a.invocationId === r.invocationId && a.call.name === r.tool))
      && !receipts.some(r => r.status === "FAILED" && !acknowledged.has(r.invocationId))) {
    for (const r of unsettled) pendingPresentation.set(r.invocationId, { progressShown: r.progressShown === 1 });
  }
  const settledReceipts = receipts.filter(r => !pendingPresentation.has(r.invocationId));
  let failed = false;
  for (const receipt of settledReceipts) {
    if (receipt.status === "RUNNING") {
      await repository.finishToolInvocation({ conversationId, runVersion, invocationId: receipt.attemptId ?? receipt.invocationId,
        status: "UNKNOWN", errorMessage: uncertainMessage ?? "工具执行结果暂时无法确认，请先核对操作记录，避免重复操作。" });
    }
    if (receipt.status === "FAILED") {
      // Only a later model decision can supersede a known failure, never a sibling in the same batch.
      if (!acknowledged.has(receipt.invocationId)) failed = true;
    }
    else if (receipt.status !== "SUCCEEDED") uncertain = true;
    completed.add(receipt.invocationId);
  }
  if (uncertain) return { started, ...turnTiming, uncertain: true, ...(uncertainMessage && { uncertainMessage }) };
  // The saved ledger precedes its batch. Replay receipts, never actions, before
  // filtering completed members or compacting their payloads for the model.
  const ledger = new DeliveryLedger(batch?.deliveries);
  const settled = new Map(settledReceipts.map(r => [r.invocationId, r]));
  for (const action of batch?.actions ?? []) {
    const row = settled.get(journalIdentity(conversationId, runVersion, action));
    if (!row || row.tool !== action.call.name) continue;
    if (row.tool === "plan_tasks" && row.status === "SUCCEEDED") {
      try { ledger.require(JSON.parse(action.call.arguments)?.deliveryGoals); }
      catch { /* Legacy invalid arguments cannot establish a new target. */ }
    } else if (["generate_document","convert_document","emit_artifact"].includes(row.tool) || row.tool === "run_python" || row.tool === "image_generate" || row.tool === "image_edit"
        || row.tool === "create_gallery" || row.tool === "update_gallery") {
      ledger.observe(action.call, projectedReceipt(row).result);
    }
  }
  const deliveries = ledger.snapshot();
  // Unstarted actions may depend on the failed step. Return the receipts for
  // read-only synthesis instead of replaying the batch or claiming an unknown write.
  const actions = batch?.actions.filter(a => !completed.has(journalIdentity(conversationId, runVersion, a))) ?? [];
  if (batch && !failed) {
    if (actions.length || (batch.decisionOnly && receipts.length)) return { started, ...turnTiming, generation: state.generation, batch: { ...batch, actions, deliveries },
      ...(pendingPresentation.size && { pendingPresentation }),
      receipts: settledReceipts.length ? boundedToolResults(settledReceipts.map(projectedReceipt), 64_000) : undefined };
  }
  // A continuation model response may have been lost. Summarize durable receipts with
  // tools disabled instead of asking a fresh model to recreate the old plan.
  const recovered: RecoveredTurn = { started, ...turnTiming, generation: state.generation, deliveries,
    receipts: receipts.length ? boundedToolResults(receipts.map(projectedReceipt), 64_000) : undefined };
  if (batch && receipts.length) {
    // An exhausted batch still fences previously applied instructions and writes.
    // Exclude reservations for siblings skipped after a failed action.
    const reserved = new Set(await Promise.all(actions.filter(a => !a.readOnly)
      .map(async a => (await planAction(conversationId, runVersion, a.call, 0)).signature)));
    recovered.signatures = batch.signatures.filter(key => !reserved.has(key));
    if (batch.steeringVersion !== undefined) recovered.steeringVersion = batch.steeringVersion;
  }
  return recovered;
}
