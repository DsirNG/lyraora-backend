import { baselineVersion } from '../agent-migration-baseline.mjs';
import {spawnSync} from 'node:child_process';
import {pagesCheck} from './pages-check.mjs';
import {createHash,randomBytes} from 'node:crypto';
import {mkdirSync,mkdtempSync, writeFileSync, unlinkSync, rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const root=resolve(import.meta.dirname,'../..');
const wrangler=join(root,'node_modules/wrangler/bin/wrangler.js');
const agent=process.env.CF_AGENT_ACCOUNT_ID, core=process.env.CF_CORE_ACCOUNT_ID;
const service='dinqor-agent-staging';
const parent='dinqor-agent-transport-check';
const runId=randomBytes(8).toString('hex');
const ttl=String(Date.now()+12*60_000);
const checks=[];
function ensure(ok, message) { if (!ok) throw Error(message); }
function wr(account,args,asJson=true,cwd=root) {
  const command=spawnSync(process.execPath,[wrangler,...args],{cwd,encoding:'utf8',timeout:180_000,
    env:{...process.env,CLOUDFLARE_ACCOUNT_ID:account,CI:'true',WRANGLER_SEND_METRICS:'false',NO_COLOR:'1'}});
  if (command.status!==0) {
    const text=command.stderr+command.stdout;
    const code=text.match(/(?:code[\s"':]+)(\d+)/i)?.[1];
    const reason=/not authenticated|loggedIn[^a-z]+false|run `wrangler login`/i.test(text)?'Wrangler login required':['not enabled','not authorized','not registered','not found','invalid','failed to fetch','fetch failed','not supported','requires','cannot','Missing','unavailable'].find(s=>text.toLowerCase().includes(s.toLowerCase()));
    throw Error(`Wrangler ${args.slice(0,args[0]==='pages'?2:1).join(' ')} failed (${code || 'no code'}, ${reason || command.error?.code || 'inspect locally'})`);
  }
  if (!asJson) return command.stdout;
  try { return JSON.parse(command.stdout); } catch { throw Error(`Unexpected Wrangler ${args[0]} output`); }
}
function checkStage() {
  const dbs=wr(agent,['d1','list','--json']);
  ensure(dbs.length===1 && dbs[0].name===service && /^[a-f0-9-]{36}$/.test(dbs[0].uuid),'Expected only staging D1');
  const sql='SELECT (SELECT COUNT(*) FROM d1_migrations) AS migrations, (SELECT COUNT(*) FROM agent_conversation) AS chats, (SELECT COUNT(*) FROM agent_model_charge) AS charges, (SELECT COUNT(*) FROM agent_turn) AS turns, (SELECT COUNT(*) FROM agent_event) AS events';
  const [r]=wr(agent,['d1','execute',service,'--remote','--json','--command',sql]);
  const c=r?.results?.[0];
  ensure(r?.success && c?.migrations===baselineVersion && ['chats','charges','turns','events'].every(k=>c[k]===0),'Staging is not empty');
  return dbs[0].uuid;
}
function versions() {
  return [ [core,'dinqor-gateway'],[agent,service],[agent,parent] ].map(([account,name])=>{
    const v=wr(account,['deployments','status','--name',name,'--json']).versions;
    ensure(v?.length===1 && v[0].percentage===100 && v[0].version_id,'Unexpected deployment split');
    return v[0].version_id;
  }).join(':');
}
function preview(role,vars,keys,uuid) {
  const account=role==='agent'?agent:core;
  const worker=role==='agent'?parent:'dinqor-gateway';
  const name=`check-${role[0]}-${runId}`;
  const folder=mkdtempSync(join(tmpdir(),'dinqor-check-'));
  const config=join(folder,'wrangler.json'), credentials=join(folder,'keys.json');
  const cfg={account_id:account,name:worker,main:join(import.meta.dirname,role+'.mjs'),compatibility_date:'2026-10-10',
    vars:{PROBE_UNTIL:ttl,...vars},observability:{enabled:false},
    ...(role==='agent'?{rules:[{type:'Data',globs:['**/*.ttf'],fallthrough:true}],
      d1_databases:[{binding:'DB',database_name:service,database_id:uuid}]}:{})};
  cfg.previews={vars:cfg.vars,...(cfg.d1_databases ? {d1_databases:cfg.d1_databases} : {})};
  const run=['--config',config,'--worker-name',worker,'--name',name];
  console.log(`Testing ${role} preview ${name}`);
  writeFileSync(config,JSON.stringify(cfg),{flag:'wx'});
  const record={account,folder,config,run,name,attempted:false};
  checks.push(record);
  if (process.argv[2]==='build') {
    wr(account,['deploy','--config',config,'--dry-run'],false);
    return 'https://fixture.invalid';
  }
  let data;
  try {
    writeFileSync(credentials,JSON.stringify(keys),{flag:'wx',mode:0o600});
    // Wrangler may create the named preview before the version upload fails.
    record.attempted=true;
    data=wr(account,['preview',...run,'--ignore-base-config','--secrets-file',credentials,'--json']);
    ensure(data.preview?.name===name && data.preview?.id,'Unexpected preview response');
  } finally { unlinkSync(credentials); }
  const url=[...data.deployment?.urls??[],...data.preview.urls??[]].map(s=>new URL(s))
    .find(u=>u.protocol==='https:' && u.hostname.endsWith('.workers.dev') && u.href===u.origin+'/');
  ensure(url,'No isolated workers.dev URL; check account settings');
  ensure(url.hostname.includes(worker),'Unexpected preview host');
  console.log(`${role} isolated URL ready`);
  return url.origin;
}
// All probes are read-only. Pass the temporary operator credential through stdin, not argv.
async function post(url,path,auth,method='POST') {
  const attempts=auth ? 2 : 5;
  for (let attempt=1;attempt<=attempts;attempt++) {
    const c=spawnSync(process.platform==='win32'?'curl.exe':'curl',[
      '-q','-4','--proto','=https','-sS','--connect-timeout','10','--max-time','28','-X',method,
      '--header','@-','--write-out','\\n%{http_code}',url+path],{
      input:auth?`Authorization: Bearer ${auth}\n`:'',timeout:32_000,encoding:'utf8',maxBuffer:32768,
    });
    const status=Number(c.stdout?.split('\n').at(-1));
    if (attempt<attempts && ([6,7,28,35,52,56].includes(c.status) || [502,503,504].includes(status))) {
      console.log(`Transient transport failure ${path}: ${c.status || status}`);
      await delay(auth ? 2500 : 5000*attempt); continue;
    }
    ensure(c.status===0,`Transport failure ${path}: ${c.status}`);
    let data={};
    try {data=JSON.parse(c.stdout.slice(0,c.stdout.lastIndexOf('\n')));} catch {throw Error(`Unexpected preview response ${path}: ${status}`);}
    return {status,active:data.active,revoked:data.revoked,empty:data.empty,models:data.models,
      anonymousAgent:data.anonymousAgent,anonymousClient:data.anonymousClient,anonymousIdentity:data.anonymousIdentity};
  }
}
async function fromPages(identity,client,operator) {
  const project='dinqor-check-'+runId;
  const folder=mkdtempSync(join(tmpdir(),'dinqor-cloud-'));
  const publicDir=join(folder,'public');
  mkdirSync(publicDir);
  const file=join(publicDir,'_worker.js');
  const hash=createHash('sha256').update('Bearer '+operator).digest('hex');
  writeFileSync(file,pagesCheck({identity,client,expires:ttl,hash}),{flag:'wx'});
  let created=false;
  try {
    console.log('Creating temporary Pages test client',project);
    const projects=wr(agent,['pages','project','list','--json'],true,folder);
    ensure(Array.isArray(projects) && projects.every(p=>p['Project Name'] && p['Project Name']!==project),'Unknown or existing Pages target');
    // Select Pages itself for this brand-new random name, not Wrangler's automatic Workers deployment.
    wr(agent,['pages','project','create',project,'--force','--production-branch','check','--compatibility-date','2026-10-10'],false,folder);
    created=true;
    console.log('Temporary Pages project ready');
    const output=wr(agent,['pages','deploy',publicDir,'--project-name',project,'--branch','check','--no-bundle','--commit-dirty=true'],false,folder);
    const url=output.match(/https:\/\/[a-f0-9]{8}\.[a-z0-9-]+\.pages\.dev/i)?.[0];
    ensure(url && new URL(url).hostname.split('.')[1]===project,'Unexpected Pages deployment URL');
    // The unique deployment URL can take longer to get a certificate. Only use the fresh
    // project hostname once the deployment's account-scoped URL confirms the project name.
    const origin=`https://${project}.pages.dev`;
    await delay(10000);
    const denied=await post(origin,'/verify',null);
    ensure(denied.status===401,'Unexpected Pages permission check');
    const report=await post(origin,'/verify',operator);
    console.log(JSON.stringify(report));
    ensure(report.anonymousAgent===401 && report.anonymousIdentity===401 && report.anonymousClient===401,'Cloud denial checks failed');
    return report;
  } finally {
    unlinkSync(file);
    rmdirSync(publicDir);
    if (created) {
      try {
        wr(agent,['pages','project','delete',project,'--yes'],false,folder);
        console.log('Removed temporary Pages test client',project);
      } catch (error) {
        console.error('Cleanup pending for temporary Pages test client',project,error.message);
        process.exitCode=1;
      }
    }
    try {rmdirSync(folder);} catch {console.log('Isolated local Wrangler cache retained');}
  }
}
async function run() {
  const build=process.argv[2]==='build';
  const cloud=process.argv[2]==='verify-cloud';
  ensure(build || cloud || process.argv[2]==='verify','Use build, verify or verify-cloud');
  let db, before;
  if (!build) {
    ensure([agent,core].every(id=>/^[0-9a-f]{32}$/.test(id)) && agent!==core && process.env.CLOUDFLARE_ACCOUNT_ID===agent,'Choose distinct accounts');
    const accounts=wr(agent,['whoami','--json']).accounts;
    ensure(accounts.some(a=>a.id===core && a.name==='dinqor') && accounts.some(a=>a.id===agent && /Account$/.test(a.name)),'Wrong accounts');
    before=versions(); db=checkStage();
  }
  const key=()=>randomBytes(48).toString('base64url');
  const JWT_SECRET=key(), CORE_SERVICE_TOKEN=key(), AGENT_SERVICE_TOKEN=key(), PROBE_OPERATOR=key();
  const identity=preview('identity',{}, {JWT_SECRET,INTERNAL_SERVICE_TOKEN:CORE_SERVICE_TOKEN});
  const destination=preview('agent',{CORE_SERVICE_URL:identity,AGENT_CUTOVER_MODE:'frozen'},{JWT_SECRET,CORE_SERVICE_TOKEN,INTERNAL_SERVICE_TOKEN:AGENT_SERVICE_TOKEN},db);
  const client=preview('gateway',{AGENT_SERVICE_URL:destination},{JWT_SECRET,AGENT_SERVICE_TOKEN,PROBE_OPERATOR});
  if (build) return;
  if (!cloud) for (const [url,path,method] of [[identity,'/internal/agent/auth/resolve','POST'],[destination,'/api/agent/conversations','GET'],[client,'/verify','POST']]) {
    const {status}=await post(url,path,null,method);
    console.log(`Anonymous ${path} HTTP ${status}`);
    ensure(status===401,'Unexpected anonymous response');
  }
  const report=cloud ? await fromPages(identity,client,PROBE_OPERATOR) : await post(client,'/verify',PROBE_OPERATOR);
  if (!cloud) console.log(JSON.stringify(report));
  ensure(report.status===200 && report.active===200 && report.revoked===401 && report.empty && report.models,'Preview check did not pass');
  ensure(before===versions() && db===checkStage(),'Deployment or staging drift');
  console.log('Production gateway and dark staging unchanged; staging business counts still zero');
}
try { await run(); } catch(e) {
  console.error(e.message,e.cause?.code??''); process.exitCode=1;
} finally {
  for (const c of checks.reverse()) {
    if (c.attempted) {
      try {
        wr(c.account,['preview','delete',...c.run,'--skip-confirmation'],false);
        console.log(`Removed temporary preview ${c.name}`);
      } catch (error) { console.error(`Review temporary preview ${c.name}`,error.message); process.exitCode=1; }
    }
    unlinkSync(c.config);
    try {rmdirSync(c.folder);} catch {console.log('Isolated local Wrangler cache retained');}
  }
}
