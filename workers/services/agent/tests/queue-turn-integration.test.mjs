import test from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { D1AgentRunMapper } from '../.test-build/mappers/d1-agent-run-mapper.js';
import { AgentRunService } from '../.test-build/services/agent-run-service.js';
import { runAgentRunBatch } from '../.test-build/agent-run-queue.js';

/** A real D1 schema built from the migrations, so the lease SQL is exercised for real. */
function database(status = 'ready') {
  const sql = new DatabaseSync(':memory:');
  const directory = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(directory).filter(n => n.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(name, directory), 'utf8'));
  }
  const db = {
    prepare(query) {
      let args = [];
      const bound = {
        bind(...values) { args = values; return bound; },
        async first() { return sql.prepare(query).get(...args) ?? null; },
        async all() { return { results: sql.prepare(query).all(...args) }; },
        async run() { return bound.execute(); },
        execute() {
          const statement = sql.prepare(query);
          if (statement.columns().length) {
            const results = statement.all(...args);
            return { results, meta: { changes: results.length } };
          }
          const result = statement.run(...args);
          return { results: [], meta: { changes: Number(result.changes) } };
        },
      };
      return bound;
    },
    async batch(statements) {
      sql.exec('BEGIN');
      try { const results = statements.map(s => s.execute()); sql.exec('COMMIT'); return results; }
      catch (error) { sql.exec('ROLLBACK'); throw error; }
    },
  };
  sql.exec(`INSERT INTO agent_conversation (id,user_id,title,status,run_version) VALUES (7,42,'queue turn','${status}',3)`);
  return { sql, repository: new D1AgentRunMapper(db) };
}

function service(repository) {
  return new AgentRunService(repository, {
    async candidates() {
      return { managed: true, endpoints: [{ providerId: 1, baseUrl: "https://models.example/v1",
        apiKey: "test", model: "test", apiStyle: "CHAT_COMPLETIONS" }] };
    },
  }, { async ensureAvailable() { return true; }, async chargeTokens() {} });
}

function delivery(body, attempts = 1) {
  const state = { acks: 0, retries: 0 };
  return { body, attempts, state, ack() { state.acks += 1; }, retry() { state.retries += 1; } };
}

const approvals = {
  async executeApprovedDecision() {},
  async releaseApprovedExecution() {},
};

test('a queued turn completes without any response stream, then a redelivery is ignored', async () => {
  const { sql, repository } = database();
  mock.method(globalThis, "fetch", async () => new Response(
    'data: {"choices":[{"delta":{"content":"后台执行完成"}}]}\n\ndata: [DONE]\n\n',
    { headers: { "content-type": "text/event-stream" } },
  ));
  try {
    const runs = service(repository);
    // What the HTTP handler does: claim the turn, then hand it to the queue.
    const runVersion = await runs.claimTurn(42, 7, "后台跑一轮", []);
    assert.equal(runVersion, 4);

    const message = delivery({ userId: 42, conversationId: 7, runVersion, deepThinking: false, language: {} });
    // No Response, no SSE, no waitUntil: only the batch is executed.
    await runAgentRunBatch({ queue: "dinqor-agent-runs", messages: [message] }, { runs, approvals }, { waitUntil() {} });

    assert.equal(message.state.acks, 1);
    assert.equal(message.state.retries, 0);
    const row = sql.prepare('SELECT status, error_message, run_lease_at FROM agent_conversation WHERE id = 7').get();
    assert.equal(row.status, "ready");
    assert.equal(row.error_message, null);
    assert.ok(row.run_lease_at, "the queue executor must hold the run lease");

    const answers = sql.prepare("SELECT content FROM agent_message WHERE conversation_id = 7 AND role = 'assistant'").all();
    assert.deepEqual(answers.map(answer => answer.content), ["后台执行完成"]);
    const complete = sql.prepare("SELECT count(*) AS n FROM agent_event WHERE conversation_id = 7 AND run_version = 4 AND event_type = 'complete'").get();
    assert.equal(complete.n, 1);

    // At-least-once delivery: the same message arriving again must not run a second turn.
    const duplicate = delivery({ userId: 42, conversationId: 7, runVersion, deepThinking: false, language: {} });
    await runAgentRunBatch({ queue: "dinqor-agent-runs", messages: [duplicate] }, { runs, approvals }, { waitUntil() {} });
    assert.equal(duplicate.state.acks, 1);
    assert.equal(sql.prepare("SELECT count(*) AS n FROM agent_message WHERE conversation_id = 7 AND role = 'assistant'").get().n, 1);
  } finally {
    sql.close();
  }
});

test('a queued turn that loses its run version to a newer turn is skipped instead of overwriting it', async () => {
  const { sql, repository } = database();
  let modelCalls = 0;
  mock.method(globalThis, "fetch", async () => {
    modelCalls += 1;
    return new Response(
      'data: {"choices":[{"delta":{"content":"不该出现"}}]}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  try {
    const runs = service(repository);
    const stale = await runs.claimTurn(42, 7, "第一轮", []);
    // The user cancels and starts a new turn before the consumer picks the first one up.
    await runs.cancelTurn(42, 7);
    const current = await runs.claimTurn(42, 7, "第二轮", []);
    assert.equal(current, stale + 1);

    const message = delivery({ userId: 42, conversationId: 7, runVersion: stale, deepThinking: false, language: {} });
    await runAgentRunBatch({ queue: "dinqor-agent-runs", messages: [message] }, { runs, approvals }, { waitUntil() {} });

    assert.equal(message.state.acks, 1);
    assert.equal(modelCalls, 0, "a superseded run must be dropped before it costs a model call");
    assert.equal(sql.prepare("SELECT count(*) AS n FROM agent_message WHERE conversation_id = 7 AND role = 'assistant'").get().n, 0);
    const row = sql.prepare('SELECT status, run_version FROM agent_conversation WHERE id = 7').get();
    assert.equal(row.run_version, current);
    assert.equal(row.status, "running");
  } finally {
    sql.close();
  }
});

test('two concurrent deliveries of one run version reach the model exactly once', async () => {
  const { sql, repository } = database();
  let modelCalls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  mock.method(globalThis, "fetch", async () => {
    modelCalls += 1;
    await gate;
    return new Response(
      'data: {"choices":[{"delta":{"content":"只应有一份"}}]}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  try {
    const runs = service(repository);
    const runVersion = await runs.claimTurn(42, 7, "并发投递", []);
    const body = { userId: 42, conversationId: 7, runVersion, deepThinking: false, language: {} };
    const first = delivery(body);
    const second = delivery(body);
    // Two consumers pick the same message up at the same time. The run lease is what keeps
    // this to one model call; the event log's own fencing only stops the second *answer*.
    const batches = [
      runAgentRunBatch({ queue: "dinqor-agent-runs", messages: [first] }, { runs, approvals }, { waitUntil() {} }),
      runAgentRunBatch({ queue: "dinqor-agent-runs", messages: [second] }, { runs, approvals }, { waitUntil() {} }),
    ];
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Release before asserting so a failure reports instead of hanging on the gate.
    const reached = modelCalls;
    release();
    await Promise.all(batches);

    assert.equal(reached, 1, "a concurrent duplicate must not reach the model");
    assert.equal(sql.prepare("SELECT count(*) AS n FROM agent_message WHERE conversation_id = 7 AND role = 'assistant'").get().n, 1);
    assert.equal(sql.prepare("SELECT count(*) AS n FROM agent_event WHERE conversation_id = 7 AND run_version = ? AND event_type = 'started'").get(runVersion).n, 1);
    assert.deepEqual([first.state.acks, second.state.acks], [1, 1]);
  } finally {
    sql.close();
  }
});
