import test from 'node:test';
import assert from 'node:assert/strict';
import { call, turnFixture } from './support/turn-fixture.js';
import { extractActiveBlogPost } from '../src/services/agent-run-service.js';
import { D1AgentConversationMapper } from '../src/mappers/d1-agent-conversation-mapper.js';

const delegate = (objective: string) => call('delegate_subtask', {objective, tools:['query_posts']});

test('successive delegations meter every model call exactly once, including both child syntheses', async t => {
  const { runs, bills, db } = turnFixture(t);
  const service = runs([[delegate('first')], 'evidence A', 'synthesis A', [delegate('second')], 'evidence B', 'synthesis B', 'final'], {async execute() { return {data:{}, answer:'ok'}; }} as any);
  const v = await service.claimTurn(42, 7, '调研两个主题', []);
  assert.equal((await service.executeTurn(42, 7, v, () => {})).ok, true);
  assert.equal((service as any).callModel.mock.callCount(), 7);
  assert.equal(bills.length, 7);
  assert.equal(new Set(bills).size, 7);
  const ledger = db.raw.prepare('SELECT charge_json FROM agent_model_charge ORDER BY rowid').all();
  assert.deepEqual(ledger.map(row => JSON.parse(String(row.charge_json)).inputTokens), [100,200,300,400,500,600,700]);
});

test('unacknowledged Core charge is retried from durable usage under the same modelCallId', async t => {
  const { runs, db } = turnFixture(t);
  const service = runs(['answer']);
  const charges: unknown[] = [];
  (service as any).billing.chargeTokens = async (charge: unknown) => { charges.push(charge); if (charges.length === 1) throw new Error('offline'); };
  const v = await service.claimTurn(42, 7, 'ask', []);
  assert.equal((await service.executeTurn(42, 7, v, () => {})).ok, true);
  assert.equal(db.raw.prepare('SELECT delivered_at FROM agent_model_charge').get()?.delivered_at, null);
  db.raw.exec("UPDATE agent_model_charge SET retry_after='2020-01-01T00:00:00.000Z'");
  await service.flushModelCharges();
  await service.flushModelCharges();
  assert.equal(charges.length, 2);
  assert.deepEqual(charges[1], charges[0]);
});

test('model and workspace see approved results, errors and unknown outcomes in order; failure is not an active draft', async t => {
  const { repo, db } = turnFixture(t);
  await repo.claimTurn(42, 7, 'question', []);
  await repo.appendEvent(7, 1, 'tool_end', {tool:'publish_post', invocationId:'pub', result:{postId:88, externalId:'receipt'}});
  await repo.appendEvent(7, 1, 'tool_error', {tool:'publish_post', invocationId:'err', error:'rejected'});
  await repo.appendEvent(7, 1, 'tool_unknown', {tool:'publish_post', invocationId:'unknown', result:{postId:89}});
  const results = await repo.recentToolResults(7) as any[];
  const workspace = await new D1AgentConversationMapper(db as any).listWorkspaceResults(7,42);
  assert.deepEqual(results.map(r => r.invocationId), ['pub','err','unknown']);
  assert.deepEqual(workspace.map(e => JSON.parse(e.dataContent).invocationId), results.map(r => r.invocationId));
  assert.equal(results[1].result.ok, false);
  assert.equal(results[2].result.outcomeUnknown, true);
  assert.deepEqual(extractActiveBlogPost(results), {postId:88});
});

test('oversized newest tool payloads are compacted without losing earlier receipts or resource anchors', async t => {
  const { repo, runs } = turnFixture(t);
  await repo.claimTurn(42, 7, 'question', []);
  await repo.appendEvent(7, 1, 'tool_result', {tool:'create_blog_draft', invocationId:'draft', result:{postId:88, title:'Saved'}});
  await repo.appendEvent(7, 1, 'tool_result', {tool:'get_blog_post', invocationId:'get', result:{post:{id:88, title:'Saved', content:'x'.repeat(65000)}}});
  for(let i=0;i<5;i++) await repo.appendEvent(7, 1, 'tool_result', {tool:'query_posts', invocationId:`query-${i}`, result:{data:'x'.repeat(60000)}});
  const results = await repo.recentToolResults(7) as any[];
  assert.ok(JSON.stringify(results).length <= 55_000);
  assert.equal(results.length, 7);
  assert.equal(results[1].result.post.id, 88);
  assert.equal(results[0].invocationId, 'draft');
  assert.deepEqual(extractActiveBlogPost(results), {postId:88, title:'Saved'});
  await repo.finishTurn(42, 7, 1, 'saved');
  const service = runs(['ok']);
  await service.claimTurn(42, 7, 'resume', []);
  assert.ok((await service.executeTurn(42, 7, 2, () => {})).ok);
  const context = (service as any).callModel.mock.calls[0].arguments[1];
  assert.match(JSON.stringify(context), /postId.{0,10}88/);
});


test('large durable receipts remain valid JSON and preserve the target for recovery', async t => {
  const { db, repo } = turnFixture(t);
  await repo.claimTurn(42, 7, 'draft', []);
  const action = { conversationId: 7, runVersion: 1, invocationId: 'draft', toolName: 'create_blog_draft', argumentsJson: '{}' };
  await repo.startToolInvocation(action);
  await repo.finishToolInvocation({ ...action, status: 'SUCCEEDED', resultJson: JSON.stringify({content:'x'.repeat(101_000), postId: 88}) });
  const row = db.raw.prepare('SELECT result_json FROM agent_tool_invocation').get();
  assert.deepEqual(JSON.parse(String(row?.result_json)), {postId: 88, truncated: true});
});
