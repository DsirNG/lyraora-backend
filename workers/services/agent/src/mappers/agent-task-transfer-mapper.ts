import type { D1Binding } from "@dinqor/worker-runtime";
import { MAX_TASK_KEYS, requireTask, type TaskEntries, type TaskIdentity, type TaskOwnership, type TaskTransferStore } from "../interfaces/agent-task-transfer.js";

export interface TaskTransaction {
  getAlarm(): Promise<number | null>;
  list(options: { limit: number }): Promise<TaskEntries>;
  put(key: string, value: unknown): Promise<void>;
}
export interface TaskStorage {
  transaction<T>(callback: (tx: TaskTransaction) => Promise<T>): Promise<T>;
}

async function readFrozen(tx: TaskTransaction): Promise<TaskEntries> {
  requireTask(await tx.getAlarm() === null);
  const entries = await tx.list({ limit: MAX_TASK_KEYS + 1 });
  requireTask(entries.size <= MAX_TASK_KEYS);
  return entries;
}

/** Only a completely empty object may receive a snapshot. No alarm, deletes or merging. */
export class DurableTaskTransferMapper implements TaskTransferStore {
  constructor(private readonly storage: TaskStorage, private readonly until: number = Infinity) {}
  read() { return this.storage.transaction(readFrozen); }
  install(entries: TaskEntries, matches: (stored: TaskEntries) => boolean) {
    return this.storage.transaction(async tx => {
      const existing = await readFrozen(tx);
      requireTask(Date.now() < this.until);
      if (existing.size) {
        requireTask(matches(existing));
        return "unchanged" as const;
      }
      for (const [key, value] of entries) await tx.put(key, value);
      requireTask(matches(await readFrozen(tx)) && Date.now() < this.until);
      return "installed" as const;
    });
  }
}

export class D1TaskOwnershipMapper implements TaskOwnership {
  constructor(private readonly db: D1Binding, private readonly matchesNamespace: (name: string) => boolean) {}
  async verify(task: TaskIdentity): Promise<boolean> {
    if (!this.matchesNamespace(task.name)) return false;
    const row = await this.db.prepare(`SELECT 1 AS owned FROM agent_conversation c
      WHERE c.id=? AND c.user_id=? AND c.run_version>=? AND c.status IN ('ready','failed')
        AND NOT EXISTS (SELECT 1 FROM json_each(?) wanted WHERE NOT EXISTS (
          SELECT 1 FROM agent_attachment a WHERE a.id=wanted.value AND a.user_id=c.user_id))`)
      .bind(task.conversationId, task.userId, task.runVersion, JSON.stringify(task.attachmentIds)).first<{owned: number}>();
    return row?.owned === 1;
  }
}
