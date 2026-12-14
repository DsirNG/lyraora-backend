import { readFileSync, readdirSync, writeFileSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '..');
const dir = join(root, 'services/agent');
const name = 'dinqor-agent-staging';
const queue = `${name}-runs`;

// A dark deployment only. Never copy production bindings, secrets, cron, routes or consumers.
export function stagingConfig(account, coreAccount, db, source) {
  if (![account, coreAccount].every(id => /^[a-f0-9]{32}$/.test(id)) || account === coreAccount)
    throw Error('Expected distinct explicit Agent and Core accounts');
  if (db?.name !== name || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(db.uuid))
    throw Error('Expected a dedicated staging database');
  if (source.name !== 'dinqor-agent' || source.main !== 'src/index.ts') throw Error('Unexpected source');
  const bindings = source.durable_objects.bindings.map(({name, class_name}) => ({name, class_name}));
  if (bindings.length !== 2 || bindings.some(b => !['AgentImageTaskObject','AgentPresentationTaskObject'].includes(b.class_name)))
    throw Error('Review Durable Object changes before deploying');
  return {
    account_id: account, name, main: '../src/index.ts', compatibility_date: source.compatibility_date,
    rules: source.rules, workers_dev: false, preview_urls: false, routes: [], triggers: {crons: []},
    vars: {AGENT_CUTOVER_MODE: 'frozen', AGENT_CHAT_ENABLED: 'false', AGENT_MCP_CLIENT_ENABLED: 'false', AGENT_RUN_TRANSPORT: 'queue',
      CORE_SERVICE_URL: 'https://dinqor-core.dinqor.workers.dev'},
    queues: {producers: [{binding:'AGENT_RUNS', queue}]},
    durable_objects: {bindings}, migrations: source.migrations,
    d1_databases: [{binding: 'DB', database_id: db.uuid, database_name: name, migrations_dir: 'migrations'}],
  };
}

export function stage(mode) {
  if (!['plan','migrate','deploy'].includes(mode)) throw Error('Use plan, migrate or deploy');
  const { CF_AGENT_ACCOUNT_ID: account, CF_CORE_ACCOUNT_ID: coreAccount, CLOUDFLARE_ACCOUNT_ID: selected } = process.env;
  if (!account || selected !== account) throw Error('Select the Agent account explicitly');
  const run = (...args) => {
    const r = spawnSync(process.execPath, [join(root,'node_modules/wrangler/bin/wrangler.js'), ...args], {
      cwd: root, encoding:'utf8', timeout: 300000, env:{...process.env, CI:'true', WRANGLER_SEND_METRICS:'false', NO_COLOR:'1'},
    });
    if (r.status !== 0) {
      const detail = (r.stderr + r.stdout).split('\n').filter(l => /ERROR|failed|code:|invalid|not found/i.test(l)).slice(-5).join('\n');
      throw Error(detail.replace(/[a-f0-9-]{24,}/ig,'[id]') || 'Wrangler failed');
    }
    return r.stdout;
  };
  const accounts = JSON.parse(run('whoami','--json')).accounts;
  if (!accounts.some(a => a.name === 'dinqor' && a.id === coreAccount) ||
      !accounts.some(a => a.id === account && !['dinqor','dinqor-web','dinqor-admin'].includes(a.name)))
    throw Error('Account selection not verified');
  const databases = JSON.parse(run('d1','list','--json')).filter(d => d.name === name);
  if (databases.length !== 1) throw Error('Provision the dedicated staging database first');
  const source = ts.parseConfigFileTextToJson('wrangler.jsonc', readFileSync(join(dir,'wrangler.jsonc'),'utf8')).config;
  const config = stagingConfig(account, coreAccount, databases[0], source);
  const files = readdirSync(join(dir,'migrations')).filter(f => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0,4)) <= 31).sort();
  if (files.length !== 31 || files.some((f,i) => Number(f.slice(0,4)) !== i+1)) throw Error('Review migration history');
  console.log(`${name}: 0001–0031 only; no public ingress, production credentials, consumers or schedules.`);
  if (mode === 'plan') return;
  const tmp = join(dir, `.wrangler-stage-${randomUUID()}`);
  mkdirSync(tmp);
  try {
    const file = join(tmp, 'wrangler.json');
    writeFileSync(file, JSON.stringify(config), {flag:'wx'});
    mkdirSync(join(tmp, 'migrations'));
    for (const f of files) copyFileSync(join(dir,'migrations',f), join(tmp,'migrations',f));
    if (mode === 'migrate') run('d1','migrations','apply','DB','--remote','--config',file);
    const result = JSON.parse(run('d1','execute','DB','--remote','--config',file,'--json','--command',
      'SELECT name FROM d1_migrations ORDER BY id; SELECT (SELECT count(*) FROM agent_model_charge) AS charges, (SELECT count(*) FROM agent_conversation) AS chats;'));
    if (JSON.stringify(result[0].results.map(r => r.name)) !== JSON.stringify(files) || result[1].results[0].charges !== 0 || result[1].results[0].chats !== 0)
      throw Error('Expected exact migrations and an empty staging database');
    console.log('Migration history and empty business tables verified');
    if (mode === 'deploy') {
      const out = run('deploy','--config',file,'--message','Dark agent staging; no production traffic');
      console.log(out.split('\n').filter(l => /Version ID|Deployed dinqor-agent-staging/.test(l)).join('\n'));
    }
  } finally { rmSync(tmp, {recursive:true, force:true}); }
}
if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) stage(process.argv[2]);
