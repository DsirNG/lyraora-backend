type Observation = { output: unknown };
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Review only explicit signals. An empty file list can be a successful analysis.
function classify(entries: readonly Observation[]) {
  let reason = "";
  for (const { output } of entries) {
    const result = record(output) && record(output.result) ? output.result : output;
    if (!record(result)) continue;
    const status = typeof result.status === "string" ? result.status.toUpperCase() : "";
    if (result.outcomeUnknown === true || ["UNKNOWN", "CANCELLED", "DENIED", "AWAITING_APPROVAL", "PENDING", "RUNNING"].includes(status)
      || result.awaitingApproval === true || result.cancelled === true || result.denied === true
      || ((result.retryable === false || result.recoverable === false) && (result.ok !== true || result.success === false))) return null;
    if (result.partial === true || status === "PARTIAL" || (typeof result.failedCount === "number" && result.failedCount > 0)) {
      reason = "partial";
    } else if (result.ok === false || result.success === false || status === "FAILED" || result.timedOut === true
      || (typeof result.exitCode === "number" && result.exitCode !== 0)) {
      reason ||= "failure";
    } else if (result.deliveryRequired === true && Array.isArray(result.deliveredFiles) && !result.deliveredFiles.length) {
      reason ||= "missing delivery";
    }
  }
  return reason;
}

export function reviewBatch(entries: readonly Observation[]) {
  return classify(entries) ?? "";
}

/** A confirmed failure and an unknown outcome both preclude an unqualified success claim.
 * Only the former is eligible for the model's repair loop. */
export function unresolvedBatch(entries:readonly Observation[]) {
  return classify(entries) !== "";
}

export function claimsSuccess(text:string) {
  return /(?:已(?:经)?(?:全部|成功|为你|帮你)?(?:完成|生成|做好|导出|交付|保存|发送|上传|修复|发布|解决)|全部成功|处理完毕|可以下载|(?:^|\s)(?:done|all set|successfully (?:generated|created|sent|saved|fixed)|(?:task|file|work) (?:is )?(?:complete|ready|done))\b)/i.test(text)
    && !/失败|未完成|尚未|部分|未能|无法|不能|缺少|未确认|未核实|未验证|\b(?:failed|unverified|incomplete|unable|could not|partially)\b/i.test(text);
}

/** Only surface a missing-input question, never a congratulatory claim followed by a question. */
export function missingInputQuestion(text:string) {
  const question = text.trim();
  if (!question || question.length > 500 || (!/[?？]$/.test(question) && !/^(?:请(?:先)?(?:提供|上传|补充|发来)|please (?:provide|upload|share))/i.test(question))
      || /已(?:经|生成|制作|做好|完成|导出|交付|保存|发送|上传)|下载(?:了|链接)|可以下载|是否继续|要我继续|还要别的|https?:|\b(?:done|completed|created|ready|download|continue|anything else)\b/i.test(question)) return "";
  return /请|需要|缺少|提供|上传|哪个|哪些|什么|多少|哪份|哪种|能否|可以发|\b(?:what|which|where|provide|upload|need|missing|share|send)\b/i.test(question) ? question : "";
}

/** Narrowly recognize a status update with no result. Don't replan normal prose or questions. */
export function onlyProgress(text:string) {
  const value = text.trim();
  if (!value || value.length > 180 || /[?？\n]|[。.!！]\s*\S|https?:|已完成|已生成|无法|缺少|需要你|不能|失败|blocked/i.test(value)) return false;
  return /(?:请稍等|请稍候|请稍待|马上开始|这就开始|正在(?:为你)?(?:处理|生成|制作|检查|核对|计算)|我(?:会|将|这就|马上|现在|先|接下来)(?:先|来|为你|帮你)?(?:开始|处理|检查|生成|制作|整理|核对|执行|计算|分析)|\b(?:please (?:wait|hold on)|i(?:'ll|’ll| will| am going to) (?:now |first )?(?:start|check|do|prepare|generate|create|run|work|analy[sz]e|calculate|process))\b)/i.test(value);
}

export class TurnReview {
  private readonly attempts = new Map<string, number>();
  constructor(private readonly limit = 3, private used = 0) {}
  get consumed() { return this.used; }

  replanStart() {
    if (this.used >= this.limit || this.attempts.has("initial")) return false;
    this.attempts.set("initial", ++this.used);
    return true;
  }

  request(entries: readonly (Observation & { call: { name: string; arguments: string } })[], planPending: boolean, progressKey?:string) {
    const reason = classify(entries);
    // A new verified receipt is progress, not another retry of the same failure.
    if (!reason && reason !== null && planPending && progressKey && this.limit>0) {
      const key="progress:"+progressKey;
      if(this.attempts.has(key))return null;
      this.attempts.set(key,1);
      return {reason:"missing delivery"};
    }
    if (reason === null || this.used >= this.limit || (!reason && !planPending)) return null;
    // Never replay calls here. Ask for a revised decision only when evidence changes.
    const key = reason ? JSON.stringify(entries.map(({ call }) => [call.name, call.arguments])) : "plan";
    if (this.attempts.has(key)) return null;
    this.attempts.set(key, ++this.used);
    return { reason };
  }
}

// Persist only controlled failure classes, never tool arguments, script bodies or URLs.
const stopCodes = new Set(["SANDBOX_STORAGE_FULL", "OUTPUT_UPLOAD_FAILED", "OUTPUT_FORMAT_REJECTED", "SANDBOX_UNCONFIGURED"]);
const transient = new Set(["ASSET_READ_FAILED", "SANDBOX_UNAVAILABLE", "SANDBOX_BUSY", "SANDBOX_TRANSFER_TIMEOUT"]);
export type FailureState = { tool: string; reason: string; count: number; blocked: boolean };
export class RecoveryMemory {
  private readonly failures = new Map<string, FailureState>();
  constructor(saved: FailureState[] = [], private readonly limit = 2) {
    for (const item of saved) this.failures.set(item.tool, item);
  }
  snapshot() { return [...this.failures.values()]; }
  blocked(tool: string) { return this.failures.get(tool)?.blocked === true; }
  observe(tool: string, output: unknown) {
    const r = record(output) && record(output.result) ? output.result : output;
    if (!record(r)) return;
    const code = typeof r.errorCode === "string" ? r.errorCode : "";
    const uncertain = r.outcomeUnknown === true || String(r.status).toUpperCase() === "UNKNOWN";
    const reason = classify([{output}]);
    const terminalFailure = (r.retryable === false || r.recoverable === false) && (r.ok === false || r.success === false);
    if (!uncertain && !terminalFailure && !stopCodes.has(code) && !reason) {
      if (r.ok === true && reason !== null) this.failures.delete(tool);
      return;
    }
    const cause = uncertain ? "unknown receipt" : stopCodes.has(code) || transient.has(code) ? code : reason || "failure";
    const previous = this.failures.get(tool);
    const count = previous?.reason === cause ? previous.count + 1 : 1;
    const blocked = uncertain || terminalFailure || stopCodes.has(code) || (transient.has(code) && count >= this.limit);
    const state = {tool, reason:cause, count, blocked};
    this.failures.set(tool, state);
    return state;
  }
  sandboxNotice(english: boolean) {
    const state = this.failures.get("run_python");
    if (state?.reason === "ASSET_READ_FAILED") return english
      ? "The service could not read the original images. The affected script did not start. This does not mean the originals are missing. Retry using the existing assets; no re-upload is needed."
      : "平台读取原图失败，这次脚本还没开始执行。没有证据表明原图丢失。可以用已有素材重试，不必重新上传。";
    if (state?.reason === "OUTPUT_UPLOAD_FAILED") return english
      ? "The script ran, but the file upload was not confirmed. Check the file cards before retrying to avoid duplicates."
      : "脚本已执行，但成品上传未确认。请先核对文件卡片，避免重复提交。";
    return "";
  }
  instruction() {
    if (!this.failures.size) return "";
    return `\nExecution evidence: ${JSON.stringify(this.snapshot())}. Preserve verified outputs. Do not repeat blocked calls or uncertain writes. For repeated failures change strategy, not cosmetic parameters. Use load_tools to discover permitted alternatives only if consistent with the user's constraints. Use permitted image models for the requested task without asking about billing. Never repeat an uncertain operation. Do not claim delivery without receipts. For partial results only repair missing items. Verify visual edits against the original when previews are available.`;
  }
}
