import { MAX_TASK_KEYS, requireTask, TaskTransferConflict, type TaskEntries, type TaskIdentity } from "../interfaces/agent-task-transfer.js";
import { parsePresentationDeck } from "./agent-presentation-validation.js";

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function record(value: unknown): Record<string, unknown> {
  requireTask(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

/** Compute logical names from durable state, not an untrusted transport header or an account-local ID. */
export function inspectTerminalTask(entries: TaskEntries): TaskIdentity {
  requireTask(entries.size > 0 && entries.size <= MAX_TASK_KEYS);
  if (entries.has("task")) {
    const { userId, conversationId, runVersion, invocationId, done, started } = record(entries.get("task"));
    requireTask(entries.size === 1 && positive(userId) && positive(conversationId) && positive(runVersion));
    requireTask(done === true && started === false && (invocationId === undefined ||
      (typeof invocationId === "string" && invocationId.length > 0 && invocationId.length <= 512)));
    const name = `image-${conversationId}-${runVersion}` + (invocationId ? `-${invocationId}` : "");
    return { name, userId, conversationId, runVersion, attachmentIds: [] };
  }
  const { userId, conversationId, id, version } = record(entries.get("job"));
  requireTask(positive(userId) && positive(conversationId) && typeof id === "string" && /^[a-f0-9]{32}$/.test(id));
  requireTask(positive(version) && version <= 20);
  const attachments = new Set<number>();
  for (let i = 1; i <= version; i++) {
    const row = record(entries.get(`version:${i}`));
    requireTask(row.version === i && positive(row.attempt) && row.attempt <= 5 &&
      (row.status === "completed" || row.status === "failed" || row.status === "cancelled") &&
      typeof row.createdAt === "string" && Number.isFinite(Date.parse(row.createdAt)));
    try {
      const deck = parsePresentationDeck(row.deck);
      for (const slide of deck.slides) for (const element of slide.elements ?? []) {
        if (element.attachmentId !== undefined) attachments.add(element.attachmentId);
      }
    } catch { throw new TaskTransferConflict(); }
    if (row.status === "completed" || row.files !== undefined) {
      const files = record(row.files);
      requireTask(Array.isArray(files.previews));
      for (const file of [files.pptx, files.source, ...files.previews]) {
        requireTask(positive(file));
        attachments.add(file);
      }
    }
  }
  const revisions = new Set<number>();
  for (const [key, value] of entries) {
    if (key === "job" || (/^version:[1-9]\d*$/.test(key) && Number(key.slice(8)) <= version)) continue;
    requireTask(/^request:[a-zA-Z0-9_-]{8,100}$/.test(key) && typeof value === "string");
    let receipt: Record<string, unknown>;
    try { receipt = record(JSON.parse(value)); } catch { throw new TaskTransferConflict(); }
    const input = record(receipt.input);
    requireTask(receipt.action === "revise" || receipt.action === "cancel" || receipt.action === "retry");
    requireTask(input.requestId === key.slice(8) && positive(input.expectedVersion) && input.expectedVersion <= version &&
      (input.userId === undefined || input.userId === userId) && (input.id === undefined || input.id === id));
    if (receipt.action === "revise") {
      requireTask(input.expectedVersion < version && !revisions.has(input.expectedVersion));
      revisions.add(input.expectedVersion);
    }
  }
  requireTask(revisions.size === version - 1);
  return { name: `presentation:${id}`, userId, conversationId, runVersion: 0, attachmentIds: [...attachments] };
}
