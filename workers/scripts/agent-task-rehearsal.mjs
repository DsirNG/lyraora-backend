import { createHash } from 'node:crypto';
import { inspectTerminalTask } from '../services/agent/.test-build/services/agent-task-inventory.js';

// Offline, frozen namespaces only. Keys are logical DO names, never account-specific object IDs.
// Treat all entries (including the opaque JSON fingerprints) as private, never log their contents.
function requireState(ok) {
  if (!ok) throw Error('Task inventory, owner, receipt or terminal state mismatch');
}
const positive = n => Number.isSafeInteger(n) && n>0;
// Require an independently reconciled inventory including receipt counts. A D1 dump cannot supply this.
export function taskDigest(db,inventory,objects) {
  requireState(inventory.length>0 && inventory.length===objects.size);
  const seen=new Set();
  const hash=createHash('sha256');
  for (const {name,userId,conversationId,keyCount} of [...inventory].sort((a,b)=>a.name<b.name?-1:1)) {
    const snapshot=objects.get(name);
    requireState(!seen.has(name) && snapshot?.alarm===null && snapshot.entries instanceof Map &&
      snapshot.entries.size===keyCount && positive(userId) && positive(conversationId));
    seen.add(name);
    const owner=db.prepare('SELECT id,user_id,run_version FROM agent_conversation WHERE id=? AND user_id=?').get(conversationId,userId);
    requireState(owner);
    const task=inspectTerminalTask(snapshot.entries);
    requireState(task.name===name && task.userId===owner.user_id && task.conversationId===owner.id && task.runVersion<=owner.run_version);
    for (const id of task.attachmentIds) {
      requireState(db.prepare('SELECT 1 FROM agent_attachment WHERE id=? AND user_id=?').get(id,userId));
    }
    hash.update(JSON.stringify([name,[...snapshot.entries].sort(([a],[b])=>a<b?-1:1)])+'\n');
  }
  return hash.digest('hex');
}

// No merges into partially populated namespaces. Replays require full parity, including receipts.
export function rehearseTasks(sourceDb,targetDb,inventory,source,target) {
  requireState(source!==target && sourceDb!==targetDb);
  const expected=taskDigest(sourceDb,inventory,source);
  const candidate=target.size ? target : structuredClone(source);
  requireState(taskDigest(targetDb,inventory,candidate)===expected);
  return candidate;
}
