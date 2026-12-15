/** The workspace and the next model turn read the same durable tool event families.
 * Never turn a missing or uncertain external receipt into a successful action. */
export const TOOL_RESULT_EVENTS = ["tool_result", "tool_end", "tool_error", "tool_unknown"] as const;
const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

/** Newest first. An UNKNOWN receipt supersedes any earlier optimistic result for
 * that attempt, without hiding separate retries or unrelated legacy events. */
export function visibleToolEvents<T extends { eventType?: string; dataContent: string }>(rows: T[]): T[] {
  const unknown = new Set<string>();
  return rows.filter(row => {
    if (!unknown.size && row.eventType !== "tool_unknown") return true;
    const payload: unknown = JSON.parse(row.dataContent);
    if (!record(payload) || typeof payload.invocationId !== "string") return true;
    if (unknown.has(payload.invocationId)) return false;
    if (row.eventType === "tool_unknown") unknown.add(payload.invocationId);
    return true;
  }).reverse();
}

export function projectToolEvent(type: string, payload: unknown): unknown {
  if (!record(payload) || (type !== "tool_error" && type !== "tool_unknown")) return payload;
  const result = record(payload.result) ? payload.result : {};
  return { ...payload, result: { ...result, ok: false,
    ...(payload.error ? { error: payload.error } : {}),
    ...(type === "tool_unknown" ? { outcomeUnknown: true } : {}),
  } };
}

const fields = ["invocationId", "tool", "objective", "completed", "galleryId", "resolvedCount", "expectedCount", "partial", "id", "postId", "externalId", "assetId", "taskId", "planId", "seriesId",
  "approvalId", "approved", "requiresApproval", "pendingApproval", "attachmentId", "presentationId", "quizSessionId", "reminderId", "platform", "ok", "status", "deliveryStatus",
  "outcomeUnknown", "cancelled", "errorCode", "title", "error", "receiptNote", "url", "publicUrl"];

function compactFields(value: Record<string, unknown>) {
  const result: Record<string, unknown> = {};
  for (const key of fields) {
    const field = value[key];
    if (typeof field === "string") {
      if ((key === "url" || key === "publicUrl") && field.length > 512) continue;
      result[key] = field.slice(0, key === "url" || key === "publicUrl" ? 512 : 180);
    } else if (typeof field === "boolean" || typeof field === "number") result[key] = field;
  }
  return result;
}

/** Model-only projection for the latest body read; do not add source text to persisted receipts. */
export function articleExcerpt(value: unknown) {
  if (!record(value) || value.tool !== "get_blog_post" || !record(value.result)) return;
  const draft = value.result.draft;
  if (!record(draft) || typeof draft.content !== "string" || typeof draft.bodyVersion !== "string"
      || typeof draft.offset !== "number" || !Number.isSafeInteger(draft.offset)) return;
  // locate can place the match 160 units into the page; leave room for the whole search term.
  const content = draft.content.slice(0, 384).replace(/[\uD800-\uDBFF]$/, "");
  const nextOffset = content.length < draft.content.length ? draft.offset + content.length : draft.nextOffset;
  return { ...compactFields(value), truncated: true, result: { ...compactFields(value.result), draft: {
    bodyVersion: draft.bodyVersion, canRestore: draft.canRestore, offset: draft.offset, nextOffset,
    totalChars: draft.totalChars, content,
  } } };
}

export function receipt(value: unknown): unknown {
  if (!record(value)) return { truncated: true };
  const result = record(value.result) ? value.result : {};
  const core = compactFields(result);
  if (value.tool === "plan_tasks" && Array.isArray(result.items)) {
    core.unfinished = result.unfinished;
    core.items = result.items.filter(record).filter(row => row.status === "PENDING" || row.status === "IN_PROGRESS" || row.status === "PAUSED")
      .slice(0, 20).map(compactFields);
  }
  if (value.tool === "delegate_subtask" && typeof result.findings === "string" && result.findings) {
    core.findings = result.findings.slice(0, 1200).replace(/[\uD800-\uDBFF]$/, "");
  }
  if (record(result.post)) core.post = compactFields(result.post);
  for (const key of ["posts", "images", "files"]) {
    const items = result[key];
    if (Array.isArray(items)) core[key] = items.slice(0, 3).filter(record).map(compactFields);
  }
  return { ...compactFields(value), result: core, truncated: true };
}

/** Never truncate serialized JSON mid-field: recovery must still be able to read IDs. */
export function journalResult(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length <= 100_000) return raw;
  try {
    const compact = receipt({ result: JSON.parse(raw) });
    if (record(compact) && record(compact.result)) return JSON.stringify({ ...compact.result, truncated: true });
  } catch { /* Legacy non-JSON output has no recoverable structured fields. */ }
  return JSON.stringify({ truncated: true });
}

/** Reserve space for all compact receipts first. Spend the remaining budget on full
 * results newest-first. One large document cannot evict every previous resource ID. */
export function boundedToolResults(values: unknown[], budget = 55_000): unknown[] {
  const rows = values.slice(-40);
  const compact = rows.map(receipt);
  const projected: Array<{ index: number; size: number; full: number }> = [];
  let remaining = budget - 2;
  for (let i = rows.length - 1; i >= 0; i--) {
    const full = JSON.stringify(rows[i]).length;
    const short = JSON.stringify(compact[i]).length;
    const size = Math.min(full, short) + 1;
    if (size > remaining) continue;
    remaining -= size;
    projected.push({ index: i, size: size - 1, full });
  }
  return projected.map(({ index, size, full }) => {
    if (full - size > remaining) return compact[index];
    remaining -= full - size;
    return rows[index];
  }).reverse();
}
