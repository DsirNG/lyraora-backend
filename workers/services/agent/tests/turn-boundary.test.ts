import test from "node:test";
import assert from "node:assert/strict";
import { handleAgentRunRequest } from "../src/controllers/agent-run-controller.js";
import { turnFixture } from "./support/turn-fixture.js";

const base = 'https://local/api/agent/conversations/7/';
const previous = 'turn-000000000000001';
const current = 'turn-000000000000002';

test('claim rolls back message, version and dispatch intent as one transaction', async t => {
  const { db, repo } = turnFixture(t);
  db.raw.exec(`CREATE TRIGGER fail_message BEFORE INSERT ON agent_message BEGIN SELECT RAISE(ABORT, 'insert failed'); END`);
  await assert.rejects(repo.claimTurn(42, 7, 'first', [], { clientTurnId: previous }), /insert failed/);
  const row = await repo.findOwnedConversation(42, 7);
  assert.equal(row!.status, 'ready');
  assert.equal(row!.runVersion, 0);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM agent_turn').get()?.n, 0);
});

test('a submitted client turn id can claim only once, including after completion', async t => {
  const { repo } = turnFixture(t);
  const v = await repo.claimTurn(42, 7, 'first', [], {clientTurnId: previous});
  await repo.finishTurn(42, 7, v!, 'done');
  assert.equal(await repo.claimTurn(42, 7, 'first', [], {clientTurnId: previous}), null);
  assert.equal((await repo.recentMessages(7)).length, 2);
});

test('late and ambiguous HTTP stops cannot cancel a newer turn or its child jobs', async t => {
  const { repo, runs } = turnFixture(t);
  const service = runs([]);
  const stopped: string[] = [];
  (service as any).blogAgent = { async cancel(_user: number, id: string) { stopped.push(id); } };
  const stop = async (data?: unknown) => (await handleAgentRunRequest(new Request(base + 'cancel', {
    method: 'POST', body: JSON.stringify(data),
  }), service, async () => 42))!.status;
  const v1 = await service.claimTurn(42, 7, 'first', [], {clientTurnId: previous});
  await repo.finishTurn(42, 7, v1, 'ok');
  const v2 = await service.claimTurn(42, 7, 'second', [], {clientTurnId: current});
  await repo.startToolInvocation({ conversationId: 7, runVersion: v2, invocationId: 'agent-7-2-child', toolName: 'blog_generate', argumentsJson: '{}' });
  assert.equal(await stop({runVersion: v1}), 409);
  assert.equal(await stop({clientTurnId: previous}), 409);
  assert.equal(await stop(), 409);
  assert.equal(await stop({runVersion: 'oops'}), 400);
  assert.equal(await repo.isCancellationRequested(42, 7, v2), false);
  assert.deepEqual(stopped, []);
  assert.equal(await stop({clientTurnId: current}), 200);
  assert.deepEqual(stopped, ['agent-7-2-child']);
  assert.equal(await repo.isCancellationRequested(42, 7, v2), true);
  assert.equal(await stop({runVersion: v2}), 200);
  assert.deepEqual(stopped, ['agent-7-2-child']);
});

for (const count of [1, 100, 204]) {
  test(`SSE drains terminal writes after ${count} events, including a concurrent finish and a cursor`, async t => {
    const { repo, runs } = turnFixture(t);
    const service = runs([]);
    const v = await repo.claimTurn(42, 7, 'question', []);
    const skipped = await repo.appendEvent(7, v!, 'started', {});
    for (let i = 0; i < count; i++) await repo.appendEvent(7, v!, 'answer_delta', String(i));
    const finish = async () => {
      await repo.appendEvent(7, v!, 'answer_delta', 'tail');
      await repo.finishTurn(42, 7, v!, 'done');
    };
    if (count === 1) {
      const list = repo.ownedEventPage.bind(repo);
      repo.ownedEventPage = async (...args) => {
        const page = await list(...args);
        repo.ownedEventPage = list;
        await finish();
        return page;
      };
    } else await finish();
    const response = await handleAgentRunRequest(new Request(base + 'events?runVersion=1&afterEventId=' + skipped), service, async () => 42);
    const body = await response!.text();
    const ids = Array.from(body.matchAll(/^id: (\d+)/gm), m => Number(m[1]));
    assert.deepEqual(ids, Array.from({length: count + 2}, (_, i) => i + skipped + 1));
    assert.match(body, /event: complete/);
  });
}
