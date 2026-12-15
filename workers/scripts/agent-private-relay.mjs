// Operator process only. No global fetch, plaintext task, production route, or automatic retry.
import {randomBytes} from 'node:crypto';
import {signClusterServiceToken} from '../packages/runtime/src/index.ts';
import {MAX_TASK_BYTES,taskRelayScope} from '../services/agent/src/interfaces/agent-task-transfer.ts';
import {transferFrozenTasks} from './agent-task-relay.mjs';

const fail=()=>Error('Private task transfer unverified; keep both writers frozen');
const check=ok=>{if(!ok) throw fail();};
const hash=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const validAuth=value=>typeof value==='string' && /^[a-zA-Z0-9+/]{43}=$/.test(value);

async function bounded(response,max) {
  const reader=response.body?.getReader();
  check(reader);
  const chunks=[];
  let length=0;
  try {
    for (;;) {
      const {value,done}=await reader.read();
      if (done) break;
      length+=value.byteLength;
      check(length<=max);
      chunks.push(value);
    }
    return Buffer.concat(chunks,length);
  } finally {await reader.cancel();}
}

// Both ports must be named service bindings, on separate authenticated Wrangler connections.
// Only the operator has both authorization keys. It is never given the capsule key.
function privateChannel({source,destination,epoch,until}) {
  check(typeof epoch==='string' && /^[A-Za-z0-9_-]{16,64}$/.test(epoch));
  check(Number.isSafeInteger(until) && until>Date.now() && until<=Date.now()+3600000);
  check(validAuth(source?.auth) && validAuth(destination?.auth) && source.auth!==destination.auth);
  check(typeof source.binding?.fetch==='function' && typeof destination.binding?.fetch==='function' &&
    source.binding!==destination.binding);
  async function call(side,action,kind,ref,body) {
    const token=await signClusterServiceToken(side.auth,taskRelayScope(action,kind,until,ref,epoch));
    const remaining=until-Date.now();
    check(remaining>0);
    const timeout=Math.min(remaining,45000);
    const headers={'x-task-kind':kind,'x-task-reference':ref,'x-dinqor-service-token':token};
    if (body) {headers['content-type']='application/octet-stream';headers['x-task-size']=String(body.length);}
    const request=new Request('https://agent-transfer.internal/v1/'+action,{method:'POST',body,headers,
      signal:AbortSignal.timeout(timeout),redirect:'manual'});
    // A bridged fetch may ignore a signal. Independently bound the wait, including the response body.
    let timer;
    try {
      return await Promise.race([
        side.binding.fetch(request).then(response=>decode(response,action,ref)),
        new Promise((_,reject)=>{timer=setTimeout(()=>reject(fail()),timeout);}),
      ]);
    } finally {clearTimeout(timer);}
  }
  async function decode(response,action,ref) {
    check(response.status===200 && !response.redirected && response.headers.get('cache-control')==='no-store');
    if (action==='challenge') {
      check(response.headers.get('content-type')==='application/octet-stream');
      const proof=await bounded(response,256);
      check(proof.length>28 && Date.now()<until);
      return proof;
    }
    if (action==='snapshot') {
      const digest=response.headers.get('x-agent-task-sha256');
      check(hash(digest) && response.headers.get('content-type')==='application/octet-stream');
      const bytes=await bounded(response,MAX_TASK_BYTES+28);
      check(bytes.length>28 && Date.now()<until);
      return {bytes,digest};
    }
    check(response.headers.get('content-type')?.split(';')[0]==='application/json');
    const data=JSON.parse((await bounded(response,512)).toString('utf8'));
    if (action==='confirm') {
      check(data.confirmed===true && data.nonce===ref && Date.now()<until);
      return;
    }
    const {digest,outcome,targetId}=data;
    check(Date.now()<until && digest===ref && hash(targetId) && (action==='restore' ?
      ['installed','unchanged'].includes(outcome) : outcome==='verified'));
    return {digest,outcome,targetId};
  }
  const probe=async()=>{
    const nonce=randomBytes(32).toString('hex');
    try {
      const proof=await call(source,'challenge','IMAGE_TASKS',nonce);
      await call(destination,'confirm','IMAGE_TASKS',nonce,proof);
    } catch {throw fail();}
  };
  const copy=async(kind,sourceId,action)=>{
    try {
      check(['IMAGE_TASKS','PRESENTATION_TASKS'].includes(kind) && hash(sourceId) && ['restore','verify'].includes(action));
      const {bytes,digest}=await call(source,'snapshot',kind,sourceId);
      return await call(destination,action,kind,digest,bytes);
    } catch {throw fail();}
  };
  return {probe,copy};
}

export async function verifyPrivateRelays(options) {
  await privateChannel(options).probe();
}

export async function transferWithPrivateRelays({source,destination,epoch,until,inspect,resume=false}) {
  const channel=privateChannel({source,destination,epoch,until});
  let ready=false;
  return transferFrozenTasks({epoch,resume,copy:async(...args)=>{
    if (!ready) {await channel.probe();ready=true;}
    return channel.copy(...args);
  },inspect:async()=>{
    const observation=await inspect();
    check(observation?.until===until);
    return observation;
  }});
}
