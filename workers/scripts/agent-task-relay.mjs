import {createHash} from 'node:crypto';
import {requireSameInventory} from './agent-object-inventory.mjs';

const kinds=['IMAGE_TASKS','PRESENTATION_TASKS'];
const hash=v=>typeof v==='string' && /^[0-9a-f]{64}$/.test(v);
const check=ok=>{if(!ok) throw Error('Frozen task transfer incomplete; keep both writers disabled');};
function requireFrozen(state,epoch,now) {
  check(state?.epoch===epoch && state.d1Parity===true && state.reconciled===true && state.neverActivated===true);
  check(Number.isSafeInteger(state.until) && state.until>now && state.until<=now+3600000);
  for (const side of [state.source,state.destination]) {
    check(side?.mode==='frozen' && side.schedulerOff===true && side.lateWork===false);
    for (const key of ['runs','runs-dlq']) {
      const q=side.queues?.[key];
      check(q?.consumers===0 && q.empty===true && q.messages===0 && q.bytes===0);
    }
    for (const kind of kinds) {
      const object=side.objects?.[kind];
      check(hash(object?.summary?.digest) && typeof object.storedIds==='function');
    }
  }
  check(state.source!==state.destination && kinds.some(k=>state.source.objects[k].summary.stored>0));
}

// Operator process only. The inspect port must re-read deployment, D1, queues and both namespace lists.
// copy(kind, sourceId, action) runs the private relays and returns only the destination ID, outcome
// and validated digest. Never journal object IDs or payloads. No silent retries or cleanup on failure.
export async function transferFrozenTasks({epoch,inspect,copy,resume=false}) {
  check(typeof epoch==='string' && /^[A-Za-z0-9_-]{16,64}$/.test(epoch));
  const before=await inspect();
  requireFrozen(before,epoch,Date.now());
  const receipts=new Map(), targets=new Map(),snapshots=new Map(),summary={};
  const digest=createHash('sha256').update(`tasks-v1:${epoch}\n`);
  for (const kind of kinds) {
    const a=before.source.objects[kind].summary,b=before.destination.objects[kind].summary;
    check(a.digest!==b.digest && (b.stored===0 || (resume===true && b.stored<=a.stored)));
    targets.set(kind,new Set());
    summary[kind]={installed:0,unchanged:0,verified:0};
  }
  const observe=async()=>{
    const current=await inspect();
    requireFrozen(current,epoch,Date.now());
    check(current.until===before.until);
    for (const kind of kinds) {
      requireSameInventory(before.source.objects[kind],current.source.objects[kind]);
      const target=current.destination.objects[kind],ids=targets.get(kind);
      check(ids.size===before.source.objects[kind].summary.stored && ids.size===target.summary.stored);
      for (const id of target.storedIds()) check(ids.has(id));
    }
    return current;
  };
  for (const action of ['restore','verify']) {
    for (const kind of kinds) {
      for (const sourceId of before.source.objects[kind].storedIds()) {
        check(Date.now()<before.until && hash(sourceId));
        const key=kind+':'+sourceId;
        const result=await copy(kind,sourceId,action);
        check(Date.now()<before.until && hash(result?.targetId) && hash(result.digest));
        if (action==='restore') {
          check(!receipts.has(key) && !targets.get(kind).has(result.targetId));
          check(result.outcome==='installed' || result.outcome==='unchanged');
          receipts.set(key,{targetId:result.targetId,digest:result.digest});
          targets.get(kind).add(result.targetId);
        } else {
          const old=receipts.get(key);
          check(result.outcome==='verified' && old?.targetId===result.targetId && old.digest===result.digest);
          digest.update(`${key}:${old.targetId}:${old.digest}\n`);
        }
        summary[kind][result.outcome]++;
      }
    }
    const current=await observe();
    if (action==='restore') {
      for (const kind of kinds) snapshots.set(kind,current.destination.objects[kind]);
    } else {
      for (const kind of kinds) {
        requireSameInventory(snapshots.get(kind),current.destination.objects[kind]);
        check(summary[kind].verified===targets.get(kind).size);
      }
    }
  }
  return {summary,digest:digest.digest('hex')};
}
