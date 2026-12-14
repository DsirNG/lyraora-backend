// Maintenance only. Remote service bindings stay on their respective accounts. No public target URL.
import {mkdtemp,writeFile,unlink,rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {transferWithPrivateRelays,verifyPrivateRelays} from './agent-private-relay.mjs';

const error=()=>Error('Private relay connection or evidence incomplete; do not switch writers');
const check=ok=>{if(!ok) throw error();};
const roles=['source','destination'];
const account=value=>typeof value==='string' && /^[a-f0-9]{32}$/.test(value);
const version=value=>typeof value==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);

// No CLI and no implicit approval: the caller must supply independent, fresh observations, two
// authorization keys and explicit release pins. The relay operator never receives the encryption key.
export async function runPrivateRelay(options,openProxy) {
  const {epoch,until,source,destination,inspect,mode}=options;
  check(['probe','transfer','resume'].includes(mode) && typeof inspect==='function');
  // A process-wide Wrangler selection must not collapse the two independently pinned connections.
  if (!openProxy) check(!process.env.CLOUDFLARE_ACCOUNT_ID && !process.env.CF_ACCOUNT_ID);
  check(account(source?.account) && account(destination?.account) && source.account!==destination.account);
  check(version(source.version) && version(destination.version) && source.version!==destination.version);
  check(Number.isSafeInteger(until) && until>Date.now() && until<=Date.now()+3600000);
  const observe=async()=>{
    const state=await inspect();
    check(state?.epoch===epoch && state.until===until && Date.now()<until);
    for (const role of roles) {
      const side=state[role];
      check(side?.account===options[role].account && side.version===options[role].version && side.percentage===100 &&
        side.service==='dinqor-agent' && side.role===role && side.mode==='frozen' && side.schedulerOff===true);
    }
    return state;
  };
  const dirs=[],connections=[];
  try {
    await observe();
    const open=openProxy??(await import('wrangler')).getPlatformProxy;
    const ports={};
    for (const role of roles) {
      const dir=await mkdtemp(join(tmpdir(),'dinqor-relay-'));
      dirs.push(dir);
      const configPath=join(dir,'wrangler.json');
      const config={name:`agent-relay-${randomBytes(8).toString('hex')}`,account_id:options[role].account,
        compatibility_date:'2026-10-10',workers_dev:false,preview_urls:false,
        services:[{binding:'RELAY',service:'dinqor-agent',entrypoint:'AgentTransferV1',remote:true}]};
      await writeFile(configPath,JSON.stringify(config),{flag:'wx',mode:0o600});
      const proxy=await open({configPath,persist:false,envFiles:[],remoteBindings:true});
      connections.push(proxy);
      ports[role]={binding:proxy.env.RELAY,auth:options[role].auth};
    }
    if (mode==='probe') {
      await verifyPrivateRelays({...ports,epoch,until});
      await observe();
      return {verified:true};
    }
    return await transferWithPrivateRelays({...ports,epoch,until,inspect:observe,resume:mode==='resume'});
  } catch {throw error();}
  finally {
    const closed=await Promise.allSettled(connections.map(async p=>p.dispose()));
    const removed=await Promise.allSettled(dirs.map(async dir=>{
      try {await unlink(join(dir,'wrangler.json'));} finally {await rmdir(dir);}
    }));
    check([...closed,...removed].every(result=>result.status==='fulfilled'));
  }
}
