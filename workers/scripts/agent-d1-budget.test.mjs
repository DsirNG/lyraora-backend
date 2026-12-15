// Local workerd D1 only. Exercise the built mappers after the Agent test build.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getPlatformProxy } from 'wrangler';
import { testD1 } from './test-d1.mjs';
import { D1AdminConversationMapper } from '../services/agent/.test-build/mappers/d1-admin-conversation-mapper.js';
import { D1AgentRunMapper } from '../services/agent/.test-build/mappers/d1-agent-run-mapper.js';
import { D1AgentToolApprovalMapper } from '../services/agent/.test-build/mappers/d1-agent-tool-approval-mapper.js';

// Count first() via all() so D1 metadata is available even on misses.
function metered(db, t) {
  let reads = 0, writes = 0;
  function record(result) {
    assert.equal(result.success, true);
    reads += result.meta.rows_read;
    writes += result.meta.rows_written;
    return result;
  }
  return {
    prepare(sql) {
      return { all: async () => record(await db.prepare(sql).all()), bind(...args) {
        const statement = db.prepare(sql).bind(...args);
        return { statement, all: async () => record(await statement.all()),
          first: async () => record(await statement.all()).results[0] ?? null };
      } };
    },
    async batch(statements) { return (await db.batch(statements.map(s => s.statement))).map(record); },
    check(label, maxReads, maxWrites) {
      t.diagnostic(`${label}: ${reads} reads, ${writes} writes`);
      assert.ok(Number.isSafeInteger(reads) && reads <= maxReads, `${label}: ${reads} reads`);
      assert.ok(Number.isSafeInteger(writes) && writes <= maxWrites, `${label}: ${writes} writes`);
      reads = writes = 0;
    },
  };
}

test('D1 row budgets: 10k event export, idle outboxes and approvals', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-d1-budget-'));
  const configPath = join(dir, 'wrangler.json');
  writeFileSync(configPath, JSON.stringify({ name: 'agent-budget', compatibility_date: '2026-01-01',
    d1_databases: [{ binding: 'DB', database_name: 'local-test', database_id: 'local-test' }] }));
  const source = testD1(new URL('../services/agent/migrations/', import.meta.url));
  let proxy;
  try {
    proxy = await getPlatformProxy({ configPath, persist: false, envFiles: [] });
    const db = proxy.env.DB;
    // Copy the migrated schema only, including partial indexes and triggers.
    for (const { sql } of source.sqlite.prepare(`SELECT sql FROM sqlite_master
      WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid`).all()) await db.prepare(sql).run();
    const seq = 'WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<10000)';
    await db.prepare(`INSERT INTO agent_conversation(id,user_id,title,status,run_version) VALUES(1,2,'demo','running',1)`).run();
    await db.prepare(`${seq} INSERT INTO agent_event(conversation_id,run_version,event_type,data_content)
      SELECT 1,1,'delta','{}' FROM seq`).run();
    await db.prepare(`${seq} INSERT INTO agent_turn(conversation_id,run_version,claim_id) SELECT 1,i,'old-'||i FROM seq`).run();
    await db.prepare(`${seq} INSERT INTO agent_model_charge(model_call_id,charge_json,delivered_at)
      SELECT 'old-'||i,'{}','2025-01-01' FROM seq`).run();
    const binding = metered(db, t);
    const runs = new D1AgentRunMapper(binding);
    for (const rows of [await runs.pendingDispatches(), await runs.pendingApprovalDispatches(), await runs.pendingModelCharges()]) {
      assert.deepEqual(rows, []);
    }
    binding.check('idle minute', 20, 0);
    const repo = new D1AdminConversationMapper(binding);
    const snapshot = await repo.inspect(1, { section: 'messages', afterId: 0, untilId: null, limit: 50 });
    assert.equal(snapshot.counts.events, 10000);
    let cursor = 0, seen = 0;
    do {
      const page = await repo.inspect(1, { section: 'events', afterId: cursor,
        untilId: snapshot.upperIds.events, limit: 50, pageOnly: true });
      for (const event of page.records) assert.equal(event.id, ++seen);
      cursor = page.nextAfterId;
    } while (cursor !== null);
    assert.equal(seen, 10000);
    binding.check('snapshot and event export', 50000, 0);
    const approvals = new D1AgentToolApprovalMapper(binding);
    for (const fail of [false, true]) {
      const invocationId = `test-${fail}`;
      const pending = await approvals.createPendingApproval({ userId: 2, conversationId: 1, runVersion: 1,
        invocationId, toolName: 'demo', argumentsJson: '{"n":1}', requestFingerprint: 'test', summaryJson: '{}' });
      const decision = await approvals.decideApproval(2, 1, pending.approval.id, true, null);
      assert.equal(decision.approval.status, 'APPROVED');
      assert.equal(decision.argumentsJson, '{"n":1}');
      const id = fail ? await approvals.failInvocation(2, 1, 1, invocationId, 'test', false)
        : await approvals.completeInvocation(2, 1, 1, invocationId, { ok: true });
      const base = fail ? 10003 : 10000;
      assert.deepEqual([pending.eventId, decision.eventId, id], [base + 1, base + 2, base + 3]);
      binding.check(fail ? 'approval failure' : 'approval success', 100, 100);
    }
  } finally {
    source.close();
    await proxy?.dispose();
    unlinkSync(configPath);
    rmdirSync(dir);
  }
});
