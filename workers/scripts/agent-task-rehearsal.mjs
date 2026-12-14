import { createHash } from 'node:crypto';
import { parsePresentationDeck } from '../services/agent/.test-build/services/agent-presentation-validation.js';

// Offline, frozen namespaces only. Keys are logical DO names, never account-specific object IDs.
// Treat all entries (including the opaque JSON fingerprints) as private, never log their contents.
function requireState(ok) {
  if (!ok) throw Error('Task inventory, owner, receipt or terminal state mismatch');
}
const positive = n => Number.isSafeInteger(n) && n>0;
function validateDeck(db,owner,name,entries) {
  const job=entries.get('job');
  requireState(job?.userId===owner.user_id && job.conversationId===owner.id && /^[a-f0-9]{32}$/.test(job.id)
    && name===`presentation:${job.id}` && positive(job.version) && job.version<=20);
  for (let i=1;i<=job.version;i++) {
    const row=entries.get(`version:${i}`);
    requireState(row?.version===i && positive(row.attempt) && row.attempt<=5 &&
      ['completed','failed','cancelled'].includes(row.status) && Number.isFinite(Date.parse(row.createdAt)));
    parsePresentationDeck(row.deck);
    if (row.status==='completed' || row.files) {
      const f=row.files;
      requireState(Array.isArray(f?.previews));
      for (const id of [f.pptx,f.source,...f.previews]) {
        requireState(positive(id) && db.prepare('SELECT 1 FROM agent_attachment WHERE id=? AND user_id=?').get(id,owner.user_id));
      }
    }
  }
  const revisions=new Set();
  for (const [key,value] of entries) {
    if (key==='job' || (/^version:[1-9]\d*$/.test(key) && Number(key.slice(8))<=job.version)) continue;
    requireState(/^request:[a-zA-Z0-9_-]{8,100}$/.test(key) && typeof value==='string');
    let receipt;
    try { receipt=JSON.parse(value); } catch { throw Error('Invalid receipt'); }
    const input=receipt?.input;
    requireState(['revise','cancel','retry'].includes(receipt?.action) && input?.requestId===key.slice(8) &&
      positive(input.expectedVersion) && input.expectedVersion<=job.version &&
      (input.userId===undefined || input.userId===job.userId) && (input.id===undefined || input.id===job.id));
    if (receipt.action==='revise') {
      requireState(input.expectedVersion<job.version && !revisions.has(input.expectedVersion));
      revisions.add(input.expectedVersion);
    }
  }
  requireState(revisions.size===job.version-1);
}
function validateImage(owner,name,entries) {
  const task=entries.get('task');
  requireState(entries.size===1 && task?.done===true && task.started===false && task.userId===owner.user_id &&
    task.conversationId===owner.id && positive(task.runVersion) && task.runVersion<=owner.run_version &&
    (task.invocationId===undefined || (typeof task.invocationId==='string' && task.invocationId.length>0)) &&
    name===`image-${owner.id}-${task.runVersion}`+(task.invocationId?`-${task.invocationId}`:''));
}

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
    if (name.startsWith('presentation:')) validateDeck(db,owner,name,snapshot.entries);
    else validateImage(owner,name,snapshot.entries);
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
