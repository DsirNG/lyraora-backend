export interface TaskIdentity {
  name: string;
  userId: number;
  conversationId: number;
  runVersion: number;
  attachmentIds: number[];
}
export type TaskEntries = Map<string, unknown>;
export interface TaskTransferStore {
  read(): Promise<TaskEntries>;
  install(entries: TaskEntries, matches: (stored: TaskEntries) => boolean): Promise<"installed" | "unchanged">;
}
export interface TaskOwnership {
  verify(task: TaskIdentity): Promise<boolean>;
}
export const MAX_TASK_KEYS = 256;
export const MAX_TASK_BYTES = 8 * 1024 * 1024;
export class TaskTransferConflict extends Error {
  constructor() { super("Task inventory, owner, receipt or terminal state mismatch"); }
}
export function requireTask(ok: unknown): asserts ok {
  if (!ok) throw new TaskTransferConflict();
}

/** Both the operator and named binding sign the same lower-case service scope. */
export function taskRelayScope(action: 'snapshot' | 'restore' | 'verify' | 'challenge' | 'confirm', kind: 'IMAGE_TASKS' | 'PRESENTATION_TASKS',
  until: number, ref: string, epoch: string): string {
  return `agent-transfer-${action}-${kind === 'IMAGE_TASKS' ? 'image' : 'ppt'}-${until}-${ref}-` +
    Array.from(new TextEncoder().encode(epoch), b => b.toString(16).padStart(2, '0')).join('');
}
