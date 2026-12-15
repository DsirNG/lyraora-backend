import { createHash } from 'node:crypto';

function check(condition) {
  if (!condition) throw Error('Incomplete or ambiguous Durable Object inventory');
}
const idPattern=/^[0-9a-f]{64}$/;
const nsPattern=/^[0-9a-f]{32}$/;
// Pass a read-only Cloudflare page provider. No credentials, API responses or object IDs in logs.
// The live endpoint uses result_info.cursor; support the SDK cursors.after envelope as well.
export async function collectNamespace(namespace,readPage,limit=100) {
  check(typeof namespace==='string' && nsPattern.test(namespace) && Number.isSafeInteger(limit) && limit>0 && limit<=1000);
  const seen=new Set(), entries=new Map();
  let cursor, pages=0;
  do {
    check(++pages<=10000);
    const page=await readPage(namespace,cursor,limit);
    const info=page?.result_info, rows=page?.result;
    check(page?.success===true && (!page.errors || (Array.isArray(page.errors)&&!page.errors.length)) &&
      Array.isArray(rows) && rows.length<=limit && info?.count===rows.length);
    for (const row of rows) {
      check(typeof row?.id==='string' && idPattern.test(row.id) && typeof row.hasStoredData==='boolean' && !entries.has(row.id));
      entries.set(row.id,row.hasStoredData);
    }
    const flat=Object.hasOwn(info,'cursor'), nested=Object.hasOwn(info,'cursors');
    check(flat!==nested && (!nested || (info.cursors && typeof info.cursors==='object' && !Array.isArray(info.cursors))));
    cursor=flat ? info.cursor : info.cursors.after;
    if (cursor===null || cursor==='') {
      // The REST endpoint emits an explicit empty page even for a short previous page.
      check(!flat || rows.length===0);
      break;
    }
    check(typeof cursor==='string' && cursor.length>0 && cursor.length<=4096 && !seen.has(cursor) && rows.length>0);
    seen.add(cursor);
  } while (true);
  const ids=[...entries.keys()].sort();
  const hash=createHash('sha256').update(`agent-tasks:v1:${namespace}\n`);
  for (const id of ids) hash.update(`${id}:${Number(entries.get(id))}\n`);
  const storedIds=ids.filter(id=>entries.get(id));
  // Keep the worklist private to the maintenance process; only the summary is serializable.
  const summary=Object.freeze({pages,listed:ids.length,stored:storedIds.length,empty:ids.length-storedIds.length,digest:hash.digest('hex')});
  return Object.freeze({summary,storedIds:()=>storedIds.values()});
}

export function requireSameInventory(first,second) {
  const a=first?.summary,b=second?.summary;
  check(typeof a?.digest==='string' && idPattern.test(a.digest) && a.digest===b?.digest &&
    a.listed===b.listed && a.stored===b.stored && a.empty===b.empty);
}

export function agentNamespaces(bindings) {
  const names={IMAGE_TASKS:'AgentImageTaskObject',PRESENTATION_TASKS:'AgentPresentationTaskObject'};
  check(Array.isArray(bindings));
  const objects=bindings.filter(item=>item.type==='durable_object_namespace');
  check(objects.length===2 && new Set(objects.map(o=>o.namespace_id)).size===2);
  return Object.fromEntries(Object.entries(names).map(([name,cls])=>{
    const b=objects.find(o=>o.name===name && o.class_name===cls);
    check(typeof b?.namespace_id==='string' && nsPattern.test(b.namespace_id));
    return [name,b.namespace_id];
  }));
}

export function queueObservation(queue,metrics) {
  const values=[queue?.producers_total_count,queue?.consumers_total_count,metrics?.backlog_count,
    metrics?.backlog_bytes,metrics?.oldest_message_timestamp_ms];
  if (!values.every(v=>Number.isSafeInteger(v)&&v>=0)) throw Error('Incomplete Agent queue metadata');
  const [producers,consumers,messages,bytes,oldest]=values;
  return {producers,consumers,messages,bytes,empty:messages===0 && bytes===0 && oldest===0};
}

// No parallel fanout or retries: any failed request, drift or missing metadata invalidates the run.
export async function inspectAgentStorage(service,bindings,get) {
  check(['dinqor-agent','dinqor-agent-staging'].includes(service));
  const namespaces=agentNamespaces(bindings);
  const readPage=(ns,cursor,limit)=>{
    const query=new URLSearchParams({limit:String(limit)});
    if (cursor) query.set('cursor',cursor);
    return get(`/workers/durable_objects/namespaces/${ns}/objects?${query}`);
  };
  const pass=async limit=>{
    const inventory={};
    for (const [key,id] of Object.entries(namespaces)) inventory[key]=await collectNamespace(id,readPage,limit);
    return inventory;
  };
  const first=await pass(100);
  const queues={};
  for (const suffix of ['runs','runs-dlq']) {
    const name=`${service}-${suffix}`;
    const list=await get(`/queues?name=${name}`);
    const matches=list?.result?.filter(q=>q.queue_name===name);
    check(list.success===true && matches?.length===1 && typeof matches[0].queue_id==='string' && nsPattern.test(matches[0].queue_id));
    const metrics=await get(`/queues/${matches[0].queue_id}/metrics`);
    check(metrics.success===true);
    queues[suffix]=queueObservation(matches[0],metrics.result);
  }
  const second=await pass(73);
  for (const key of Object.keys(namespaces)) requireSameInventory(first[key],second[key]);
  return {objects:second,queues};
}
