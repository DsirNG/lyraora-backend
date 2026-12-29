import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../.test-build/index.js';
import { createAgentRunDispatcher } from '../.test-build/agent-run-dispatcher.js';
import { runAgentRunBatch } from '../.test-build/agent-run-queue.js';

const TURN = { userId: 42, conversationId: 7, runVersion: 4, deepThinking: true, language: { locale: 'en' } };
const APPROVAL = { kind: 'approval', userId: 42, conversationId: 7, approvalId: 12 };

function delivery(body, attempts = 1) {
  const state = { acks: 0, retries: 0 };
  return {
    body,
    attempts,
    state,
    ack() { state.acks += 1; },
    retry() { state.retries += 1; },
  };
}

const context = { waitUntil() {} };

function turnExecutor(overrides = {}) {
  return {
    async claimRunLease() { return true; },
    async releaseRunLease() {},
    async executeTurn() { return { ok: true }; },
    ...overrides,
  };
}

function approvalExecutor(overrides = {}) {
  return {
    async executeApprovedDecision() {},
    async releaseApprovedExecution() {},
    ...overrides,
  };
}

test('a delivered turn runs once with its own settings and is acknowledged', async () => {
  const calls = [];
  const runs = turnExecutor({
    async claimRunLease(userId, conversationId, runVersion) { calls.push(['lease', userId, conversationId, runVersion]); return true; },
    async executeTurn(userId, conversationId, runVersion, sink, deepThinking, _abort, language) {
      sink(99, 'answer_delta', 'ignored by the queue');
      calls.push(['execute', userId, conversationId, runVersion, deepThinking, language]);
      return { ok: true };
    },
  });
  const message = delivery(TURN);
  await runAgentRunBatch({ queue: 'dinqor-agent-runs', messages: [message] }, { runs, approvals: approvalExecutor() }, context);

  assert.deepEqual(calls, [['lease', 42, 7, 4], ['execute', 42, 7, 4, true, { locale: 'en' }]]);
  assert.equal(message.state.acks, 1);
  assert.equal(message.state.retries, 0);
});

test('a duplicate turn delivery loses the lease and is acknowledged without running twice', async () => {
  let leases = 0;
  const executions = [];
  const runs = turnExecutor({
    async claimRunLease() { leases += 1; return leases === 1; },
    async executeTurn(_userId, _conversationId, runVersion) { executions.push(runVersion); return { ok: true }; },
  });
  const first = delivery(TURN);
  const second = delivery(TURN);
  await runAgentRunBatch({ queue: 'dinqor-agent-runs', messages: [first, second] }, { runs, approvals: approvalExecutor() }, context);

  assert.deepEqual(executions, [4]);
  assert.equal(first.state.acks, 1);
  assert.equal(second.state.acks, 1);
  assert.equal(second.state.retries, 0);
});

test('malformed deliveries are dropped instead of poisoning the batch', async () => {
  const executed = [];
  const runs = turnExecutor({ async executeTurn() { executed.push('turn'); return { ok: true }; } });
  const approvals = approvalExecutor({ async executeApprovedDecision() { executed.push('approval'); } });
  const bodies = [
    null, 'text', [], [1, 2],
    { userId: 0, conversationId: 7, runVersion: 4, deepThinking: false },
    { userId: 42, conversationId: 7, runVersion: 4 },
    { userId: '42', conversationId: 7, runVersion: 4, deepThinking: false },
    { kind: 'approval', userId: 42, conversationId: 7 },
    { kind: 'unknown', userId: 42, conversationId: 7, runVersion: 4, deepThinking: false },
  ];
  const messages = bodies.map((body) => delivery(body));
  await runAgentRunBatch({ queue: 'dinqor-agent-runs', messages }, { runs, approvals }, context);

  assert.deepEqual(executed, []);
  for (const message of messages) {
    assert.equal(message.state.acks, 1);
    assert.equal(message.state.retries, 0);
  }
});

test('a turn delivery that throws gives the lease back and retries so the turn is not lost', async () => {
  const calls = [];
  const runs = turnExecutor({
    async claimRunLease() { calls.push('lease'); return true; },
    async releaseRunLease() { calls.push('release'); },
    async executeTurn() { throw new Error('d1 unavailable'); },
  });
  const message = delivery(TURN, 2);
  await runAgentRunBatch({ queue: 'dinqor-agent-runs', messages: [message] }, { runs, approvals: approvalExecutor() }, context);

  assert.deepEqual(calls, ['lease', 'release']);
  assert.equal(message.state.retries, 1);
  assert.equal(message.state.acks, 0);
});

test('an approval delivery resumes the decided approval and is acknowledged', async () => {
  const calls = [];
  const approvals = approvalExecutor({
    async executeApprovedDecision(userId, conversationId, approvalId) {
      calls.push(['execute', userId, conversationId, approvalId]);
    },
  });
  const message = delivery(APPROVAL);
  await runAgentRunBatch({ queue: 'dinqor-agent-runs', messages: [message] }, { runs: turnExecutor(), approvals }, context);

  assert.deepEqual(calls, [['execute', 42, 7, 12]]);
  assert.equal(message.state.acks, 1);
  assert.equal(message.state.retries, 0);
});

test('an approval delivery that throws gives its lease back and retries', async () => {
  const calls = [];
  const approvals = approvalExecutor({
    async executeApprovedDecision() { throw new Error('d1 unavailable'); },
    async releaseApprovedExecution(userId, conversationId, approvalId) {
      calls.push(['release', userId, conversationId, approvalId]);
    },
  });
  const message = delivery(APPROVAL, 2);
  await runAgentRunBatch({ queue: 'dinqor-agent-runs', messages: [message] }, { runs: turnExecutor(), approvals }, context);

  assert.deepEqual(calls, [['release', 42, 7, 12]]);
  assert.equal(message.state.retries, 1);
  assert.equal(message.state.acks, 0);
});

test('the dispatcher only queues when the transport is enabled and a producer is bound', async () => {
  const sent = [];
  const producer = { async send(body) { sent.push(body); } };
  const enqueue = (dispatcher) => dispatcher.enqueue(TURN);

  const inline = createAgentRunDispatcher({});
  assert.equal(inline.mode, 'inline');
  assert.equal(await enqueue(inline), false);

  const noBinding = createAgentRunDispatcher({ AGENT_RUN_TRANSPORT: 'queue' });
  assert.equal(noBinding.mode, 'inline');
  assert.equal(await enqueue(noBinding), false);

  const explicitInline = createAgentRunDispatcher({ AGENT_RUN_TRANSPORT: 'inline', AGENT_RUNS: producer });
  assert.equal(explicitInline.mode, 'inline');
  assert.equal(await enqueue(explicitInline), false);
  assert.deepEqual(sent, []);

  // A bound producer means queue execution even without the variable: a missing var must
  // never silently send long work back into the request lifetime.
  const boundOnly = createAgentRunDispatcher({ AGENT_RUNS: producer });
  assert.equal(boundOnly.mode, 'queue');
  assert.equal(await enqueue(boundOnly), true);

  const queued = createAgentRunDispatcher({ AGENT_RUN_TRANSPORT: 'queue', AGENT_RUNS: producer });
  assert.equal(queued.mode, 'queue');
  assert.equal(await enqueue(queued), true);
  assert.equal(await queued.enqueue(APPROVAL), true);

  assert.deepEqual(sent, [TURN, TURN, APPROVAL]);
});

test('the worker exports a queue handler so enqueued work is actually consumed', () => {
  assert.equal(typeof worker.fetch, 'function');
  assert.equal(typeof worker.queue, 'function');
});

test('the deployed config pairs the run queue producer with a consumer that drains it', () => {
  // Comments in this file are full-line only, so stripping those lines leaves valid JSON.
  const raw = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8')
    .replace(/^\s*\/\/.*$/gm, '');
  const config = JSON.parse(raw);
  const producers = config.queues?.producers ?? [];
  const consumers = config.queues?.consumers ?? [];

  const producer = producers.find((entry) => entry.binding === 'AGENT_RUNS');
  assert.ok(producer, 'AGENT_RUNS producer binding is required');
  const consumer = consumers.find((entry) => entry.queue === producer.queue);
  assert.ok(consumer, `no consumer drains ${producer.queue}, so queued turns would never run`);
  assert.equal(consumer.max_batch_timeout, 0, 'a turn must start immediately, not after a batch window');
});

test('a checkpoint releases its fence before publishing, retries failed sends, never resumes an approval', async () => {
  for (const mode of ['ok','failed','approval']) {
    const events=[]; const message=delivery(TURN);
    const runs=turnExecutor({
      async executeTurn(...args){ assert.equal(args.at(-1),true); return {ok:true,handoff:true,awaitingApproval:mode==='approval'}; },
      async releaseRunLease(){events.push('release');}
    });
    await runAgentRunBatch({queue:'runs',messages:[message]}, {runs,approvals:approvalExecutor(),async enqueue(work){
      assert.deepEqual(work,TURN);events.push('enqueue');return mode!=='failed';
    }},context);
    assert.deepEqual(events.slice(0,2),mode==='approval'?[]:['release','enqueue']);
    assert.equal(message.state.acks,Number(mode!=='failed'));
    assert.equal(message.state.retries,Number(mode==='failed'));
  }
});

test('validates all explicit reasoning levels without accepting arbitrary provider options', async () => {
  const { isEffort } = await import('../.test-build/reasoning.js');
  for (const level of ['none','minimal','low','medium','high','xhigh','max']) assert.equal(isEffort(level), true);
  for (const level of ['auto','unlimited',true,null,{}]) assert.equal(isEffort(level), false);
});

test("effort is scoped to the model and the provider API on failover", async () => {
  const { modelEfforts, isEffortList } = await import("@dinqor/worker-runtime/reasoning");
  const { endpointEffort } = await import("../.test-build/reasoning.js");
  const responses = modelEfforts("gpt-6.3-astra","RESPONSES");
  assert.deepEqual(responses, ["low","medium","high","xhigh","max"]);
  assert.equal(modelEfforts("gpt-6-luna","RESPONSES").length, 6);
  assert.equal(modelEfforts("gpt-6-sol","RESPONSES").length, 6);
  assert.equal(modelEfforts("openai/gpt-5.4-mini-2026-03-17","RESPONSES").length, 5);
  assert.equal(modelEfforts("gpt-5.2-pro","RESPONSES").length, 3);
  assert.deepEqual(modelEfforts("gpt-6-luna","CHAT_COMPLETIONS"), ["none"]);
  assert.equal(endpointEffort("max",responses),"max");
  assert.equal(endpointEffort("max",modelEfforts("gpt-6.3-astra","CHAT_COMPLETIONS")),"medium");
  assert.equal(endpointEffort("high",modelEfforts("private","RESPONSES")),undefined);
  assert.deepEqual(modelEfforts("private","RESPONSES",["max","low"]),["low","max"]);
  assert.deepEqual(modelEfforts("gpt-6-luna","RESPONSES",[]),[]);
  assert.equal(isEffortList(["auto"]),false);
  assert.equal(isEffortList(["max","max"]),false);
});

test("queue preserves the Agent-only Ultra setting across a worker handoff", async () => {
  const message = delivery({ ...TURN, deepThinking: "ultra" });
  const received = [];
  const runs = turnExecutor({ async executeTurn(...args) { received.push(args[4]); return { ok: true }; } });
  await runAgentRunBatch({ queue: "dinqor-agent-runs", messages: [message] }, { runs, approvals: approvalExecutor() }, context);
  assert.deepEqual(received, ["ultra"]);
  assert.deepEqual(message.state, { acks: 1, retries: 0 });
});
