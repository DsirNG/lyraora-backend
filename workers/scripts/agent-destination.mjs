// First installation only: construct a sealed destination, never a live or a maintenance Worker.
// Provisioning and promotion are separate operator actions. No credentials or writes here.
import {isolatedAgentOrigin} from '../packages/runtime/src/agent-topology.ts';
import {agentNamespaces,queueObservation} from './agent-object-inventory.mjs';

const service='dinqor-agent';
const core='https://dinqor-core.dinqor.workers.dev';
const queue=service+'-runs';
const objects=[['IMAGE_TASKS','AgentImageTaskObject'],['PRESENTATION_TASKS','AgentPresentationTaskObject']];
const vars={AGENT_CUTOVER_MODE:'frozen',AGENT_CHAT_ENABLED:'false',AGENT_MCP_CLIENT_ENABLED:'false',
  AGENT_RUN_TRANSPORT:'queue',CORE_SERVICE_URL:core};
const uuid=id=>typeof id==='string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
function check(condition) { if (!condition) throw Error('Isolated Agent destination not verified'); }

// Observations must come from the selected account, not inferred from the checked-in source config.
export function sealedDestination({selected,agent,business,subdomain,staging,databases,workers,queues,source}) {
  check([agent,business].every(id=>typeof id==='string' && /^[a-f0-9]{32}$/.test(id)) && selected===agent && agent!==business);
  check(typeof subdomain==='string' && isolatedAgentOrigin(`https://${service}.${subdomain}.workers.dev`));
  check(Array.isArray(workers) && workers.every(w=>typeof w.id==='string' && w.id!==service) &&
    workers.filter(w=>w.id===service+'-staging').length===1);
  check(staging?.name===service+'-staging' && uuid(staging.uuid));
  const db=databases.filter(d=>d.name===service);
  check(db.length===1 && uuid(db[0].uuid) && db[0].uuid!==staging.uuid &&
    databases.filter(d=>d.uuid===db[0].uuid).length===1 && databases.some(d=>d.name===staging.name && d.uuid===staging.uuid));
  for (const name of [queue,queue+'-dlq']) {
    const found=queues.filter(q=>q.queue_name===name);
    check(found.length===1);
    const state=queueObservation(found[0],found[0].metrics);
    check(state.empty && state.producers===0 && state.consumers===0);
  }
  check(source.name===service && source.main==='src/index.ts' && source.compatibility_date==='2026-10-10');
  const bindings=objects.map(([name,class_name])=>({name,class_name}));
  const migrations=objects.map(([,cls],i)=>({tag:i===0?'image-task-v1':'presentation-task-v1',new_sqlite_classes:[cls]}));
  check(JSON.stringify(bindings)===JSON.stringify(source.durable_objects.bindings) &&
    JSON.stringify(migrations)===JSON.stringify(source.migrations));
  return {account_id:agent,name:service,main:'../src/index.ts',compatibility_date:source.compatibility_date,
    rules:[{type:'Data',globs:['**/*.ttf'],fallthrough:true}],workers_dev:false,preview_urls:false,
    routes:[],triggers:{crons:[]},vars:{...vars},queues:{producers:[{binding:'AGENT_RUNS',queue}]},
    durable_objects:{bindings},migrations,d1_databases:[{binding:'DB',database_name:service,database_id:db[0].uuid}]};
}

export function verifySealedBindings(bindings,database) {
  check(uuid(database) && Array.isArray(bindings) && bindings.length===Object.keys(vars).length+4);
  const map=new Map(bindings.map(b=>[b.name,b]));
  check(map.size===bindings.length && map.get('DB')?.type==='d1' && map.get('DB').id===database &&
    map.get('AGENT_RUNS')?.type==='queue' && map.get('AGENT_RUNS').queue_name===queue);
  for (const [name,value] of Object.entries(vars)) {
    check(map.get(name)?.type==='plain_text' && map.get(name).text===value);
  }
  agentNamespaces(bindings);
}
