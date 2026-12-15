// Explicit read-only operator command; never receives message bodies or calls Durable Objects.
import { spawnSync } from 'node:child_process';
import { join,resolve } from 'node:path';
import { verifySealedBindings } from './agent-destination.mjs';
import { inspectAgentStorage } from './agent-object-inventory.mjs';

const root=resolve(import.meta.dirname,'..');
const wrangler=join(root,'node_modules/wrangler/bin/wrangler.js');
const {CF_AGENT_ACCOUNT_ID:agent,CF_CORE_ACCOUNT_ID:core,CLOUDFLARE_ACCOUNT_ID:selected}=process.env;
const [role,expected]=process.argv.slice(2);
function check(ok,message) { if (!ok) throw Error(message); }
function wr(...args) {
  const response=spawnSync(process.execPath,[wrangler,...args,'--json'],{cwd:root,windowsHide:true,
    stdio:['ignore','pipe','pipe'],encoding:'utf8',timeout:60000,env:{...process.env,WRANGLER_SEND_METRICS:'false',NO_COLOR:'1'}});
  check(response.status===0,'Wrangler read unavailable');
  try { return JSON.parse(response.stdout); } catch { throw Error('Wrangler response unavailable'); }
}
async function run() {
  check(['source','staging','destination'].includes(role) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(expected),
    'Specify source, staging or sealed destination and the independently verified active version UUID');
  const source=role==='source', service=role==='staging'?'dinqor-agent-staging':'dinqor-agent';
  check([agent,core].every(id=>/^[a-f0-9]{32}$/.test(id)) && agent!==core && selected===(source?core:agent),
    'Select the expected account explicitly');
  const accounts=wr('whoami').accounts;
  check(accounts.some(a=>a.id===core && a.name==='dinqor') &&
    accounts.some(a=>a.id===agent && !['dinqor','dinqor-web','dinqor-admin'].includes(a.name)), 'Account mismatch');
  const confirm=()=>{
    const live=wr('deployments','status','--name',service).versions;
    check(live?.length===1 && live[0].percentage===100 && live[0].version_id===expected,'Deployment mismatch');
  };
  confirm();
  const bindings=wr('versions','view',expected,'--name',service).resources.bindings;
  if (!source) check(bindings.some(b=>b.name==='AGENT_CUTOVER_MODE'&&b.text==='frozen'),'Non-source must be frozen');
  const destination=role==='destination';
  if (destination) {
    const db=wr('d1','list').filter(d=>d.name===service);
    check(db.length===1,'Destination D1 missing');
    verifySealedBindings(bindings,db[0].uuid);
  }
  // Use the selected Wrangler OAuth login only. Never pass credentials in argv, files or logs.
  const auth=wr('auth','token');
  check(auth.type==='oauth' && typeof auth.token==='string' && auth.token.length>0,'Wrangler OAuth required');
  const get=async path=>{
    const url=new URL(`https://api.cloudflare.com/client/v4/accounts/${selected}${path}`);
    const response=await fetch(url,{method:'GET',redirect:'error',signal:AbortSignal.timeout(18000),
      headers:{Authorization:`Bearer ${auth.token}`}});
    check(response.ok,'Cloudflare inventory request failed');
    return response.json();
  };
  const result=await inspectAgentStorage(service,bindings,get);
  if (destination) {
    const domain=await get(`/workers/scripts/${service}/subdomain`);
    const schedule=await get(`/workers/scripts/${service}/schedules`);
    check(domain.success===true && domain.result?.enabled===false && domain.result.previews_enabled===false &&
      schedule.success===true && Array.isArray(schedule.result?.schedules) && schedule.result.schedules.length===0,
      'Destination ingress or schedule not verified');
    check(Object.values(result.objects).every(item=>item.summary.listed===0) &&
      Object.entries(result.queues).every(([key,q])=>q.empty && q.consumers===0 && q.producers===(key==='runs'?1:0)),
      'Expected untouched destination');
  }
  confirm();
  console.log(JSON.stringify({service,version:expected,observedAt:new Date().toISOString(),...result}));
}
run().catch(()=>{console.error('Agent metadata check incomplete. Do not promote or infer empty state.');process.exitCode=1;});
