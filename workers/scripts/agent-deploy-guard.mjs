// The ordinary deploy plan may only maintain the original single-account Agent topology.
// No mutating operations here. Never emit account IDs, credentials or binding contents.
const stop=()=>{throw Error('Agent deployment is not on the original live topology; use the reviewed single-writer procedure');};
const check=value=>{if(!value)stop();};
const validId=id=>typeof id==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);

export async function verifyOriginalAgent({read,agentDatabase,policyDatabase,policyMode,deployGateway}) {
  check(validId(agentDatabase));
  const release=async name=>{
    const versions=(await read('deployments','status','--name',name))?.versions;
    check(Array.isArray(versions) && versions.length===1 && versions[0]?.percentage===100 && validId(versions[0].version_id));
    return versions[0].version_id;
  };
  const bindings=async (name,id)=>{
    const values=(await read('versions','view',id,'--name',name))?.resources?.bindings;
    check(Array.isArray(values) && values.every(b=>b && typeof b.name==='string') &&
      new Set(values.map(b=>b.name)).size===values.length);
    return new Map(values.map(b=>[b.name,b]));
  };
  const gateway='dinqor-gateway',agent='dinqor-agent';
  const g=await release(gateway),a=await release(agent);
  const edge=await bindings(gateway,g),worker=await bindings(agent,a);
  const bound=(map,key,name)=>map.get(key)?.type==='service' && map.get(key).service===name;
  check(bound(edge,'AGENT_SERVICE',agent) && bound(worker,'CORE_SERVICE','dinqor-core'));
  check(['AGENT_WRITER_MODE','AGENT_PREVIOUS_ORIGIN','AGENT_SERVICE_URL'].every(key=>!edge.has(key)));
  check(![...worker.keys()].some(k=>k.startsWith('AGENT_TRANSFER_')));
  check(!worker.has('AGENT_CUTOVER_MODE') || worker.get('AGENT_CUTOVER_MODE').text==='live');
  check(worker.get('DB')?.type==='d1' && worker.get('DB').id===agentDatabase && worker.get('AGENT_RUNS')?.type==='queue');
  if (deployGateway && edge.has('GATEWAY_CONFIG_DB')) {
    check(validId(policyDatabase) && edge.get('GATEWAY_CONFIG_DB').id===policyDatabase &&
      policyMode && policyMode===edge.get('GATEWAY_CONFIG_MODE')?.text);
  }
  check(g===await release(gateway) && a===await release(agent));
}
