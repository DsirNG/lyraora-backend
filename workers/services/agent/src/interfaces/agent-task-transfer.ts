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
