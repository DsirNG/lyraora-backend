import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { call, turnFixture } from './support/turn-fixture.js';
import { AgentToolApprovalService } from '../src/services/agent-tool-approval-service.js';
import { D1AgentToolApprovalMapper } from '../src/mappers/d1-agent-tool-approval-mapper.js';
import { runAgentRunBatch } from '../src/agent-run-queue.js';
import type { AgentRunDispatcher, AgentRunMessage } from '../src/agent-run-dispatcher.js';
import { AgentPublicationError } from '../src/mappers/content-agent-publication-mapper.js';

const publish = (platform = 'wechat_mp', force = false) => call('publish_post', { postId: 88, platform, force });
function scenario(t: TestContext, script: (ReturnType<typeof call>[] | string)[], failures: ('known' | 'unknown')[] = [], dispatcher?: AgentRunDispatcher) {
  const { db, repo, runs } = turnFixture(t);
  const syncs: string[] = [];
  const content = { async execute() { return { data: { ok: true }, answer: 'ok' }; } } as any;
  const mapper = new D1AgentToolApprovalMapper(db as any);
  const approvals = new AgentToolApprovalService(mapper, repo, {
    async findSucceeded() { return null; },
    async sync(_user, _post, platform) {
      syncs.push(platform);
      const failure = failures.shift();
      if (failure) throw new AgentPublicationError(failure === 'known' ? 400 : 503, 'not published', failure === 'unknown');
      return { platform, externalId: 'local', url: null };
    },
  }, undefined, content, undefined, dispatcher);
  const service = runs(script, content, approvals);
  approvals.setContinuationRunner(input => service.continueAfterApproval(input));
  const start = async () => {
    const version = await service.claimTurn(42, 7, '将文章88同步到公众号和掘金', []);
    assert.equal((await service.executeTurn(42, 7, version, () => {})).awaitingApproval, true);
  };
  const decide = async (approve = true) => {
    const pending = db.raw.prepare("SELECT id FROM agent_approval WHERE status='PENDING'").all();
    assert.equal(pending.length, 1);
    await approvals.decide(42, 7, Number(pending[0].id), approve, null);
  };
  const records = () => db.raw.prepare('SELECT status,invocation_id,result_json FROM agent_tool_invocation ORDER BY id').all();
  return { repo, service, db, syncs, start, decide, records, approvals, mapper };
}

test('approval resumes the saved tail in order; the next platform needs independent consent', async t => {
  const { db, repo, syncs, start, decide, records, approvals } = scenario(t, [[publish(), publish('juejin')], 'both synced']);
  await start();
  await assert.rejects(approvals.requestPublishPost(42, 7, 1, { postId: 99, platform: 'wechat_mp' }), /无法创建/);
  assert.equal(records().length, 1, 'losing concurrent approval must not create a second pending action');
  await decide();
  assert.equal((await repo.findOwnedConversation(42, 7))!.status, 'awaiting_approval');
  assert.deepEqual(syncs, ['wechat_mp']);
  assert.deepEqual(records().map(r => r.status), ['SUCCEEDED', 'WAITING_APPROVAL']);
  await decide();
  assert.deepEqual(syncs, ['wechat_mp', 'juejin']);
  assert.equal((await repo.findOwnedConversation(42, 7))!.status, 'ready');
  assert.equal(db.raw.prepare("SELECT count(*) n FROM agent_event WHERE event_type='started'").get()?.n, 1);
  assert.equal(db.raw.prepare("SELECT count(*) n FROM agent_event WHERE event_type='complete'").get()?.n, 1);
});

test('rejecting an approval does not run the tail', async t => {
  const { repo, start, decide, syncs, records } = scenario(t, [[publish(), publish('juejin')]]);
  await start();
  await decide(false);
  assert.deepEqual(syncs, []);
  assert.equal(records().length, 1);
  assert.equal((await repo.findOwnedConversation(42, 7))!.status, 'ready');
});

test('a scoped retry preserves the failed attempt and stores its own success receipt', async t => {
  const { db, syncs, start, decide, records } = scenario(t, [[publish()], [publish()], 'recovered'], ['known']);
  await start();
  await decide();
  assert.deepEqual(syncs, ['wechat_mp', 'wechat_mp']);
  const rows = records();
  assert.deepEqual(rows.map(r => r.status), ['FAILED', 'SUCCEEDED']);
  assert.equal(rows[1].invocation_id, `${rows[0].invocation_id}:retry:1`);
  assert.equal(JSON.parse(String(rows[1].result_json)).postId, 88);
  const events = db.raw.prepare("SELECT event_type,data_content FROM agent_event WHERE event_type IN ('tool_error','tool_end') ORDER BY id").all();
  assert.deepEqual(events.map(e => e.event_type), ['tool_error', 'tool_end']);
  assert.equal(JSON.parse(String(events[1].data_content)).invocationId, rows[1].invocation_id);
});

test('recovery cannot upgrade a normal publication into a forced replacement', async t => {
  const { start, decide, syncs } = scenario(t, [[publish()], [publish('wechat_mp', true)], 'no'], ['known']);
  await start(); await decide();
  assert.deepEqual(syncs, ['wechat_mp']);
});

test('unknown retry outcome prevents any further retry or tail execution', async t => {
  const { start, decide, syncs, records } = scenario(t, [[publish(), publish('juejin')], [publish(), publish()], 'unconfirmed'], ['known', 'unknown']);
  await start(); await decide();
  assert.deepEqual(syncs, ['wechat_mp', 'wechat_mp']);
  assert.deepEqual(records().map(r => r.status), ['FAILED', 'UNKNOWN']);
});


test('queue resumes two approvals independently, including a lost delivery and duplicates', async t => {
  const messages: AgentRunMessage[] = [];
  const queue = { mode: 'queue' as const, async enqueue(work: AgentRunMessage) { messages.push(work); return true; } };
  const { db, repo, service, syncs, decide, approvals, mapper } = scenario(t, [[publish(), publish('juejin')], 'done'], [], queue);
  const dispatch = { deepThinking: false, language: {locale: 'en' as const} };
  await repo.claimTurn(42, 7, 'publish both', [], { dispatch });
  const deliver = async (body: AgentRunMessage) => {
    let acked = false;
    await runAgentRunBatch({queue:'test', messages:[{body, ack(){acked = true;}, retry(){assert.fail('unexpected retry');}}]},
      {runs:service, approvals}, {waitUntil(){}});
    assert.ok(acked);
  };
  const turn = {userId:42, conversationId:7, runVersion:1, ...dispatch};
  await deliver(turn);
  await decide();
  const first = messages.shift()!;
  assert.ok(first.kind === 'approval');
  db.raw.exec("UPDATE agent_approval SET decided_at='2020-01-01T00:00:00.000Z'");
  await service.redispatchPending(queue);
  assert.deepEqual(messages, [first]);
  assert.ok(await mapper.claimApprovedExecution(42, 7, first.approvalId, 'winner'));
  await mapper.releaseApprovedExecution(42, 7, first.approvalId, 'loser');
  assert.deepEqual(await repo.pendingApprovalDispatches(), []);
  await mapper.releaseApprovedExecution(42, 7, first.approvalId, 'winner');
  await deliver(messages.shift()!);
  await deliver(first);
  await deliver(turn);
  assert.deepEqual(syncs, ['wechat_mp']);
  assert.equal((await repo.findOwnedConversation(42, 7))?.status, 'awaiting_approval');
  await decide();
  const second = messages.shift()!;
  await deliver(second);
  await deliver(second);
  assert.deepEqual(syncs, ['wechat_mp', 'juejin']);
  assert.equal((await repo.findOwnedConversation(42, 7))?.status, 'ready');
  assert.equal(db.raw.prepare("SELECT count(*) n FROM agent_event WHERE event_type='tool_end'").get()?.n, 2);
});

test('failed final synthesis cannot undo the receipt of a successful retry', async t => {
  const { db, start, decide, records } = scenario(t, [[publish()], [publish()]], ['known']);
  await start(); await decide();
  assert.deepEqual(records().map(r => r.status), ['FAILED', 'SUCCEEDED']);
  const answer = db.raw.prepare("SELECT content FROM agent_message WHERE role='assistant' ORDER BY id DESC LIMIT 1").get();
  assert.match(String(answer?.content), /已同步/);
});

test('an ambiguous publication bypasses model synthesis and cannot continue its tail', async t => {
  const { db, start, decide, service, syncs } = scenario(t, [[publish(), publish('juejin')], 'success'], ['unknown']);
  await start(); await decide();
  assert.deepEqual(syncs, ['wechat_mp']);
  assert.equal((service as any).callModel.mock.callCount(), 1);
  const answer = db.raw.prepare("SELECT content FROM agent_message WHERE role='assistant' ORDER BY id DESC LIMIT 1").get();
  assert.match(String(answer?.content), /无法确认/);
});


test('cancelled publication cannot append a late success to the next run', async t => {
  const { db, start, repo, mapper, records } = scenario(t, [[publish()]]);
  await start();
  const id = Number(db.raw.prepare('SELECT id FROM agent_approval').get()?.id);
  await mapper.decideApproval(42, 7, id, true, null);
  await mapper.claimApprovedExecution(42, 7, id, 'sender');
  await repo.cancelTurn(42, 7, 1);
  assert.equal(records()[0].status, 'UNKNOWN');
  await repo.claimTurn(42, 7, 'next', []);
  const invocationId = String(records()[0].invocation_id);
  await assert.rejects(mapper.completeInvocation(42, 7, 1, invocationId, { ok: true }));
  await assert.rejects(mapper.failInvocation(42, 7, 1, invocationId, 'late', true));
  assert.equal(records()[0].status, 'UNKNOWN');
  const events = db.raw.prepare("SELECT event_type FROM agent_event WHERE event_type IN ('tool_end','tool_unknown')").all();
  assert.deepEqual(events.map(r => r.event_type), ['tool_unknown']);
  assert.equal((await repo.findOwnedConversation(42, 7))?.status, 'running');
});
