import assert from 'node:assert/strict';
import test from 'node:test';
import { testD1 } from '../../../scripts/test-d1.mjs';
import { D1SystemLogMapper } from '../.test-build/mappers/d1-system-log-mapper.js';
import { D1ClusterTrafficMapper } from '../.test-build/mappers/d1-cluster-traffic-mapper.js';

const now = '2026-12-14T15:00:00Z';
const entry = {occurredAt:now, service:'agent', method:'GET', path:'/api/test', routePattern:'/api/test',
  status:503, level:'ERROR', latencyMs:21, traceId:'test', reason:'unavailable'};

test('log retention uses PK ranges, honors gaps and removes expired rows before enforcing the cap', async t => {
  const db = testD1(new URL('../migrations/',import.meta.url));
  t.after(()=>db.close());
  const logs = new D1SystemLogMapper(db.binding);
  const cutoff = '2026-12-07';
  await logs.ingest([entry], cutoff);
  db.sqlite.exec(`INSERT INTO admin_system_logs(id,occurred_at,level,service,method,path,route_pattern,status,latency_ms,trace_id)
    SELECT 20000,occurred_at,level,service,method,path,route_pattern,status,latency_ms,trace_id FROM admin_system_logs LIMIT 1`);
  const stats = () => ({...db.sqlite.prepare('SELECT count(*) n,min(id) oldest,max(id) latest FROM admin_system_logs').get()});
  for (let i=0;i<50;i++) await logs.ingest(Array(59).fill(entry),cutoff);
  assert.deepEqual(stats(),{n:2952,oldest:1,latest:22950});
  await logs.ingest([...Array(48).fill(entry),{...entry,occurredAt:'2020-01-01'}],cutoff);
  assert.deepEqual(stats(),{n:3000,oldest:1,latest:22998});
  await logs.ingest([entry],cutoff);
  assert.deepEqual(stats(),{n:3000,oldest:20000,latest:23000});
  await logs.ingest([entry,entry],cutoff);
  assert.deepEqual(stats(),{n:3000,oldest:20002,latest:23002});
});

test('gateway error samples retain exactly the newest 200', async t => {
  const db = testD1(new URL('../migrations/',import.meta.url));
  t.after(()=>db.close());
  const traffic = new D1ClusterTrafficMapper(db.binding);
  for(let i=0;i<5;i++) await traffic.ingest([],Array(43).fill(entry),'2026-12-07');
  assert.deepEqual({...db.sqlite.prepare('SELECT count(*) n,min(id) oldest,max(id) latest FROM admin_gateway_error_samples').get()},
    {n:200,oldest:16,latest:215});
});

test('D1 diagnostics emit counters without results or SQL parameters', async t => {
  const { recordD1Usage } = await import('@dinqor/worker-runtime');
  const info = t.mock.method(console, 'info', () => {});
  recordD1Usage('core.logs', {meta:{changes:1}});
  recordD1Usage('core.logs', {meta:{rows_read:20,rows_written:4},results:[{id:'private'}]});
  assert.equal(info.mock.callCount(),0);
  recordD1Usage('core.logs', {meta:{rows_read:998,rows_written:0}});
  const [name, stats] = info.mock.calls[0].arguments;
  assert.equal(name,'d1.usage');
  assert.deepEqual({...stats,since:0},{workload:'core.logs',reads:1018,writes:4,statements:2,maxRead:998,since:0});
});
