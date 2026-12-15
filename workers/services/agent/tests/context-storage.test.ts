import { readFileSync, readdirSync } from 'node:fs';
import { TestD1 } from './support/d1.js';
import { strict as assert } from 'node:assert';
import test, { type TestContext } from 'node:test';
import { D1AgentConversationMapper } from '../src/mappers/d1-agent-conversation-mapper.js';
import { D1AgentMemoryMapper } from '../src/mappers/d1-agent-memory-mapper.js';
import { AgentMemoryService } from '../src/services/agent-memory-service.js';
import { AgentConversationService } from '../src/services/agent-conversation-service.js';
import { handleAgentRunRequest } from '../src/controllers/agent-run-controller.js';
import { call, turnFixture } from './support/turn-fixture.js';

function setup(t: TestContext) {
  const env = turnFixture(t);
  const { db, runs } = env;
  const chat = new D1AgentConversationMapper(db as any);
  const memory = new AgentMemoryService(new D1AgentMemoryMapper(db as any));
  db.raw.exec(`PRAGMA foreign_keys=ON;
    UPDATE agent_conversation SET run_version=2;
    INSERT INTO agent_message(conversation_id,run_version,role,kind,content) VALUES
    (7,1,'user','message','old request: paperclip'), (7,1,'assistant','answer','old answer'),
    (7,2,'user','message','paperclip new target'), (7,2,'assistant','answer','new answer');`);
  const service = runs([]);
  async function request(method = 'GET', owner = 42) {
    const response = await handleAgentRunRequest(new Request('https://local.invalid/api/agent/conversations/7/context', { method }),
      service, async () => owner);
    return { status: response!.status, data: (await response!.json() as any).data };
  }
  return { ...env, request, chat, memory };
}

test('context API is owner scoped, idle only, idempotent, free, preserves originals and excludes public sharing', async t => {
  const { request, repo, db, bills, chat } = setup(t);
  assert.equal((await request('GET', 99)).status, 404);
  assert.equal((await request('POST', 99)).status, 404);
  assert.equal((await request()).data.canCompact, true);
  const before = await repo.contextSnapshot(42, 7);
  const result = await request('POST');
  assert.equal(result.data.compacted, true);
  assert.match(result.data.summary, /old request/);
  assert.doesNotMatch(result.data.summary, /new target/);
  assert.equal((await request('POST')).data.compacted, false);
  assert.equal(await repo.compactIdle(42, 7, 2, before!.lastId, 'stale'), false);
  assert.equal((await repo.recentMessages(7)).length, 3);
  assert.equal((await chat.listMessages(7)).length, 5);
  const conversations = new AgentConversationService(chat);
  const token = await conversations.enableShare(42, 7);
  assert.equal((await conversations.getShared(token!))!.messages.length, 4);
  for (const status of ['running', 'awaiting_approval']) {
    db.raw.prepare('UPDATE agent_conversation SET status=?').run(status);
    assert.equal((await request('POST')).status, 409);
    assert.equal((await request()).data.busy, true);
  }
  assert.deepEqual(bills, []);
});

test('cold context falls back to its own last message and rejects stale compaction', async t => {
  const { repo, db } = setup(t);
  const before = await repo.contextSnapshot(42, 7);
  db.raw.exec(`INSERT INTO agent_conversation(id,user_id,title,status) VALUES(8,99,'other','ready');`);
  assert.equal((await repo.contextSnapshot(99, 8))!.lastId, 0);
  const bury = () => db.raw.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<40)
    INSERT INTO agent_message(conversation_id,role,kind,content) SELECT 8,'user','message','other' FROM seq`);
  bury();
  assert.deepEqual(await repo.contextSnapshot(42, 7), before);
  assert.equal(await repo.contextSnapshot(99, 7), null);
  db.raw.exec(`INSERT INTO agent_message(conversation_id,role,kind,content) VALUES(7,'assistant','thought','new')`);
  bury();
  assert.ok((await repo.contextSnapshot(42, 7))!.lastId > before!.lastId);
  assert.equal(await repo.compactIdle(42, 7, 2, before!.lastId, 'stale'), false);
});

test('history recall selects owned earlier raw excerpts only and never crosses a fork', async t => {
  const { chat, repo, request } = setup(t);
  await request('POST');
  assert.deepEqual(await repo.recallHistory(99, 7, 3, 'paperclip', 3), []);
  assert.deepEqual(await repo.recallHistory(42, 7, 3, '%', 3), []);
  assert.deepEqual(await repo.recallHistory(42, 7, 3, '   ', 3), []);
  const prior = await repo.recallHistory(42, 7, 2, 'Paperclip', 3);
  assert.equal(prior.length, 1);
  assert.equal(prior[0].excerpt, 'old request: paperclip');
  const fork = await chat.fork(42, 7, 3, 'test-branch-recall', 'branch');
  const matches = await repo.recallHistory(42, fork!.id, 3, 'paperclip', 5);
  assert.equal(matches.length, 1);
  assert.doesNotMatch(matches[0].excerpt, /new target/);
});

test('recall_history goes through the normal call pipeline with ephemeral excerpts and compact journal metadata', async t => {
  const { runs, db, repo } = setup(t);
  const service = runs([[call('recall_history', { query: 'paperclip' })], 'Found it.']);
  const v = await service.claimTurn(42, 7, '请核实此前的要求', []);
  assert.ok((await service.executeTurn(42, 7, v, () => {})).ok);
  const calls = (service as any).callModel.mock.calls;
  assert.ok(calls[0].arguments[4].some((tool: any) => tool.name === 'recall_history'));
  assert.match(calls[1].arguments[1].at(-1).content, /old request: paperclip/);
  const row = db.raw.prepare('SELECT result_json AS result FROM agent_tool_invocation').get();
  assert.deepEqual(JSON.parse(String(row!.result)), { matched: 2 });
  assert.doesNotMatch(JSON.stringify(await repo.listEventsAfter(7, v, 0)), /old request: paperclip/);
});

test('automatic memory deduplicates and rejects reordered updates or conflicting manual keys, including after fork', async t => {
  const { memory, chat, db } = setup(t);
  const learn = (key: string, text: string, version: number) => memory.remember(42, key, 'PREFERENCE', text, 7, 'language', version);
  const first = await learn('style', '简洁 中文', 1);
  await assert.rejects(learn('alias', '简洁   中文', 1));
  const second = await learn('style', '详细中文', 2);
  assert.equal(first.id, second.id);
  await assert.rejects(learn('style', '过时', 1));
  assert.match(await memory.context(42, '中文', 7), /详细中文/);
  assert.equal(await memory.context(42, '中文'), '');
  assert.equal(await memory.context(99, '中文', 7), '');
  const fork = await chat.fork(42, 7, 3, 'test-branch-memory', 'branch');
  assert.equal(await memory.context(42, '中文', fork!.id), '');
  const explicit = await memory.remember(42, 'style', 'PREFERENCE', '英文', null);
  await assert.rejects(learn('style', '自动覆盖', 2));
  assert.match(await memory.context(42, 'style', fork!.id), /英文/);
  assert.equal((await memory.remember(42, 'style', 'PREFERENCE', '英文', 7)).updatedAt, explicit.updatedAt);
  assert.equal((await memory.remember(42, 'style', 'PREFERENCE', '中文', 7)).sourceConversationId, 7);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM agent_context_memory').get()!.n, 0);
  await learn('other', '分支私有', 2);
  assert.equal(await chat.rewind(42, 7, 3), 'ok');
  assert.doesNotMatch(await memory.context(42, 'style', 7), /分支私有/);
  await assert.rejects(learn('other', '回退后迟到的复盘', 2));
});

test('legacy history with no compaction keeps the initial goal and newest request within forty rows', async t => {
  const { repo, db } = turnFixture(t);
  for (let i = 1; i <= 76; i++) db.raw.prepare(`INSERT INTO agent_message(conversation_id,run_version,role,kind,content)
    VALUES(7,?,'user','message',?)`).run(i, `goal-${i}`);
  const history = await repo.recentMessages(7);
  assert.equal(history.length, 40);
  assert.equal(history[0].content, 'goal-1');
  assert.equal(history[1].content, 'goal-38');
  assert.equal(history.at(-1)!.content, 'goal-76');
  assert.equal((await repo.recallHistory(42, 7, 76, 'goal-24', 1))[0].excerpt, 'goal-24');
});

test('forget can remove a learned memory in its branch without exposing another branch', async t => {
  const { memory, chat } = setup(t);
  const fork = await chat.fork(42, 7, 3, 'test-branch-forget', 'branch');
  await memory.remember(42, 'project', 'PROJECT', 'alpha', 7, '', 1);
  await memory.remember(42, 'project', 'PROJECT', 'beta', fork!.id, '', 1);
  assert.ok((await memory.executeRemember(42, 7, { action: 'delete', memoryKey: 'project' })).data.removed);
  assert.equal(await memory.context(42, 'alpha', 7), '');
  assert.match(await memory.context(42, 'beta', fork!.id), /beta/);
});

test('0028 keeps existing global preferences, summaries and unacknowledged charges intact', t => {
  const dir = new URL('../migrations/', import.meta.url);
  const sql = (name: string) => readFileSync(new URL(name, dir), 'utf8');
  const db = new TestD1(readdirSync(dir).filter(name => name.endsWith('.sql') && name < '0028').sort().map(sql).join('\n'));
  t.after(() => db.raw.close());
  db.raw.exec(`INSERT INTO agent_conversation(id,user_id,title,status) VALUES(7,42,'test','ready');
    INSERT INTO agent_message(conversation_id,run_version,role,kind,content) VALUES(7,1,'assistant','compaction','legacy');
    INSERT INTO agent_memory(user_id,memory_key,kind,content) VALUES(42,'language','PREFERENCE','中文');
    INSERT INTO agent_model_charge(model_call_id,charge_json) VALUES('conv:7:run:1','{}');`);
  db.raw.exec(sql('0028_agent_context.sql'));
  assert.equal(db.raw.prepare('SELECT content FROM agent_message').get()!.content, 'legacy');
  assert.equal(db.raw.prepare('SELECT content FROM agent_memory').get()!.content, '中文');
  assert.equal(db.raw.prepare('SELECT count(*) n FROM agent_model_charge WHERE delivered_at IS NULL AND context_json IS NULL').get()!.n, 1);
  assert.deepEqual(db.raw.prepare('PRAGMA foreign_key_check').all(), []);
});
