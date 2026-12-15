// Local workerd D1 only. Exercise the built mappers after the Agent test build.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getPlatformProxy } from 'wrangler';
import { testD1 } from './test-d1.mjs';
import { D1HotTopicsMapper } from '../services/content-automation/.test-build/mappers/d1-hot-topics-mapper.js';
import { HOT_TOPIC_PLATFORMS } from '../services/content-automation/.test-build/interfaces/hot-topics.js';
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
      return { run: async () => record(await db.prepare(sql).run()),
        all: async () => record(await db.prepare(sql).all()), bind(...args) {
        const statement = db.prepare(sql).bind(...args);
        return { statement, run: async () => record(await statement.run()), all: async () => record(await statement.all()),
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

async function localBudget(t, service, run) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-d1-budget-'));
  const configPath = join(dir, 'wrangler.json');
  writeFileSync(configPath, JSON.stringify({ name: 'agent-budget', compatibility_date: '2026-01-01',
    d1_databases: [{ binding: 'DB', database_name: 'local-test', database_id: 'local-test' }] }));
  const source = testD1(new URL(`../services/${service}/migrations/`, import.meta.url));
  let proxy;
  try {
    proxy = await getPlatformProxy({ configPath, persist: false, envFiles: [] });
    const db = proxy.env.DB;
    // Copy the migrated schema only, including partial indexes and triggers.
    for (const { sql } of source.sqlite.prepare(`SELECT sql FROM sqlite_master
      WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid`).all()) await db.prepare(sql).run();
    await run(db, metered(db, t));
  } finally {
    source.close();
    await proxy?.dispose();
    unlinkSync(configPath);
    rmdirSync(dir);
  }
}

test('D1 row budgets: public media lookup, misses and duplicate names', async t => {
  const { D1BlogMediaMapper } = await import('../services/content-automation/.test-build/mappers/d1-blog-media-mapper.js');
  await localBudget(t, 'content-automation', async (db, binding) => {
    await db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<5000)
      INSERT INTO blog_media_asset(id,user_id,url,original_name,stored_name,size,content_type)
      SELECT i,1,'/test','sample',CASE WHEN i>=4998 THEN 'shared' ELSE 'key-'||i END,1,
        CASE WHEN i=4998 THEN 'text/plain' ELSE 'image/png' END FROM seq`).run();
    const media = new D1BlogMediaMapper(binding);
    assert.equal(await media.findPublicByStoredName('absent'), null);
    assert.equal((await media.findPublicByStoredName('key-4997')).id, 4997);
    assert.equal((await media.findPublicByStoredName('shared')).id, 4999);
    binding.check('public media index', 12, 0);
  });
});

test('D1 row budgets: 10k event export, idle outboxes and approvals', async t => {
  await localBudget(t, 'agent', async (db, binding) => {
    const seq = 'WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<10000)';
    await db.prepare(`INSERT INTO agent_conversation(id,user_id,title,status,run_version) VALUES(1,2,'demo','running',1)`).run();
    await db.prepare(`${seq} INSERT INTO agent_event(conversation_id,run_version,event_type,data_content)
      SELECT 1,1,'delta','{}' FROM seq`).run();
    await db.prepare(`${seq} INSERT INTO agent_turn(conversation_id,run_version,claim_id) SELECT 1,i,'old-'||i FROM seq`).run();
    await db.prepare(`${seq} INSERT INTO agent_model_charge(model_call_id,charge_json,delivered_at)
      SELECT 'old-'||i,'{}','2025-01-01' FROM seq`).run();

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
  });
});

test('D1 row budgets: full 48h hot boards, one refresh and legacy drain', async t => {
  await localBudget(t, 'content-automation', async (db, binding) => {
    await db.prepare('INSERT INTO hot_topic_refresh_state(id) VALUES(1)').run();
    await db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<288)
      INSERT INTO hot_topic_snapshot(platform, fetched_at, created_at, items_json)
      SELECT value, strftime('%Y-%m-%dT%H:%M:%fZ','2026-12-15', '-'||(i*10)||' minutes'),'now','[]'
      FROM json_each(?) CROSS JOIN seq`).bind(JSON.stringify(HOT_TOPIC_PLATFORMS)).run();
    for (const day of [1, 2]) {
      const { id } = await db.prepare(`INSERT INTO hot_topic_snapshot(platform,fetched_at,created_at)
        VALUES('weibo',?,'now') RETURNING id`).bind(`2026-12-0${day}`).first();
      await db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<50)
        INSERT INTO hot_topic_item(snapshot_id,platform,rank,title,normalized_title)
        SELECT ?,'weibo',i,'item'||i,'item'||i FROM seq`).bind(id).run();
    }
    const repo = new D1HotTopicsMapper(binding);
    const items = Array.from({ length: 50 }, (_, i) => ({ rank: i+1, title: 'item'+i, normalizedTitle: 'item'+i,
      evidence: { likes: i }, hot: 30, hotLabel: '', url: '', category: null, tag: null }));
    const fetchedAt = '2026-12-15T00:00:00.000Z';
    for (const platform of HOT_TOPIC_PLATFORMS) await repo.saveSnapshot({ platform, boardName: platform, fetchedAt }, items);
    binding.check('15 boards of 50 items', 400, 80);
    await repo.pruneSnapshots('2026-12-13T00:10:00.000Z');
    binding.check('expiry including one 50-item legacy board', 1500, 300);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM hot_topic_item').first()).n, 50);
    assert.equal(await repo.latestSnapshotFetchedAt(), fetchedAt);
    const boards = await repo.latestAndBaselineSnapshots();
    assert.equal(boards.size, HOT_TOPIC_PLATFORMS.length);
    for (const pair of boards.values()) {
      assert.deepEqual(pair[0].items, items);
      assert.equal(pair[1].fetchedAt, '2026-12-14T23:00:00.000Z');
    }
    binding.check('freshness and latest/baseline for all platforms', 1000, 0);
  });
});

test('D1 row budgets: long conversation, 60 streamed deltas and reconnect', async t => {
  await localBudget(t, 'agent', async (db, binding) => {
    await db.prepare(`INSERT INTO agent_conversation(id,user_id,title,status,run_version) VALUES(1,2,'demo','ready',1000)`).run();
    await db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<1000)
      INSERT INTO agent_message(conversation_id,run_version,role,kind,content)
      SELECT 1,i,'user','message','old-'||i FROM seq`).run();
    await db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<10000)
      INSERT INTO agent_event(conversation_id,run_version,event_type,data_content)
      SELECT 1,1000,'delta','{}' FROM seq`).run();
    const runs = new D1AgentRunMapper(binding);
    await db.prepare(`INSERT INTO agent_message(conversation_id,run_version,role,kind,content)
      VALUES(1,1000,'assistant','answer','old answer')`).run();
    const version = await runs.claimTurn(2, 1, 'new', []);
    assert.equal(version, 1001);
    binding.check('claim', 100, 50);
    const context = await runs.recentMessages(1);
    assert.equal(context.length, 40);
    assert.equal(context[0].content, 'old-1');
    assert.equal(context.at(-1).content, 'new');
    assert.equal(context[1].content, 'old-964');
    assert.equal(new Set(context.map(row => row.id)).size, 40);
    assert.equal('pinned' in context[0], false);
    binding.check('message context', 180, 0);
    assert.equal((await runs.contextSnapshot(2, 1)).lastId, context.at(-1).id);
    binding.check('active conversation snapshot', 30, 0);
    await runs.previousDelivery(2, 1, version);
    binding.check('previous delivery', 20, 0);
    let cursor = 0;
    for (let i = 0; i < 60; i++) {
      const id = await runs.appendEvent(1, version, 'delta', { text: 'a' });
      const page = await runs.ownedEventPage(2, 1, version, cursor);
      assert.equal(page.running, true);
      assert.deepEqual(page.events.map(e => e.id), [id]);
      cursor = id;
    }
    const end = await runs.finishTurn(2, 1, version, 'a'.repeat(60));
    const reconnect = await runs.ownedEventPage(2, 1, version, 0);
    assert.equal(reconnect.running, false);
    assert.equal(reconnect.events.length, 61);
    assert.equal(reconnect.events.at(-1).id, end.completeEventId);
    binding.check('stream and reconnect', 1000, 300);
  });
});

test('D1 row budgets: 2k-message project skips plain chat rows for files, galleries, and media lookups', async t => {
  const { D1ProjectMapper } = await import('../services/agent/.test-build/mappers/d1-project-mapper.js');
  const { D1ProjectKnowledgeMapper } = await import('../services/agent/.test-build/mappers/d1-project-knowledge-mapper.js');
  const { GalleryStore } = await import('../services/agent/.test-build/services/agent-gallery.js');
  await localBudget(t, 'agent', async (db, binding) => {
    await db.prepare(`INSERT INTO agent_project(id,user_id,name) VALUES(10,2,'长篇项目')`).run();
    await db.prepare(`INSERT INTO agent_conversation(id,user_id,title,status,run_version)
      VALUES(1,2,'第一集','ready',50),(2,2,'第二集','ready',1)`).run();
    await db.prepare(`INSERT INTO agent_project_binding(conversation_id,project_id) VALUES(1,10),(2,10)`).run();
    await db.prepare(`INSERT INTO agent_attachment(id,user_id,object_key,name,content_type,size_bytes,media_asset_id)
      VALUES(1,2,'k/doc','母稿.docx','application/msword',2048,NULL),
            (2,2,'k/img','角色设定.png','image/png',4096,88)`).run();
    await db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<2000)
      INSERT INTO agent_message(conversation_id,run_version,role,kind,content)
      SELECT 1,1,CASE WHEN i%2=1 THEN 'user' ELSE 'assistant' END,
        CASE WHEN i%2=1 THEN 'message' ELSE 'answer' END,'普通对话正文-'||i FROM seq`).run();
    await db.prepare(`INSERT INTO agent_message(conversation_id,run_version,role,kind,content,attachments_json) VALUES
      (1,2,'user','message','上传母稿和设定','[{"id":1},{"id":2}]'),
      (1,3,'assistant','artifact','{"kind":"gallery","id":"g-1","title":"第一集分镜","items":[{"position":1,"assetId":77}]}',NULL)`).run();

    const kb = new D1ProjectKnowledgeMapper(binding);
    const proj = new D1ProjectMapper(binding);
    const gallery = new GalleryStore(binding);
    const scope = { userId: 2, conversationId: 2, runVersion: 1 };

    assert.equal((await kb.listProjectFiles(2, 10)).length, 1);
    assert.equal((await kb.listProjectGalleries(2, 10)).length, 1);
    assert.equal((await proj.files(scope, '', 0)).length, 1);
    assert.equal((await proj.galleries(scope)).length, 1);
    assert.equal((await proj.media(scope, '', 0, 0)).length, 2);
    assert.equal((await gallery.get(2, 1, 'g-1')).items[0].assetId, 77);
    // All 6 queries combined must stay far under scanning even once through the 2,000 text messages.
    binding.check('project files, galleries, media, and gallery lookup across 2k text messages', 120, 0);
  });
});

// Opt in after pnpm check: $env:D1_ACCEPTANCE='1'; node --test scripts/agent-d1-budget.test.mjs
// Only local Agent D1. No network, model calls, or real charges. Fixture setup is excluded.
if (process.env.D1_ACCEPTANCE === '1') test('five concurrent Agent users, 20 turns each', async t => {
  await localBudget(t, 'agent', async (db, binding) => {
    const users = [1, 2, 3, 4, 5];
    for (const user of users) {
      await db.prepare(`INSERT INTO agent_conversation(id,user_id,title,status,run_version)
        VALUES(?,?,'demo','ready',1000)`).bind(user, user).run();
      await db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<1000)
        INSERT INTO agent_message(conversation_id,run_version,role,kind,content)
        SELECT ?,i,'user','message','old-'||i FROM seq`).bind(user).run();
      await db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<10000)
        INSERT INTO agent_event(conversation_id,run_version,event_type,data_content)
        SELECT ?,1000,'answer_delta','"old"' FROM seq`).bind(user).run();
    }
    await Promise.all(users.map(async user => {
      const owner = `worker-${user}`;
      const runs = new D1AgentRunMapper(binding, owner);
      for (let i = 1; i <= 20; i++) {
        const key = `${user}-${i}`;
        const version = await runs.claimTurn(user, user, key, [], { clientTurnId: key });
        assert.equal(version, 1000 + i);
        assert.equal(await runs.claimRunLease(user, user, version, owner), true);
        assert.equal((await runs.recentMessages(user)).at(-1).content, key);
        assert.ok((await runs.contextSnapshot(user, user)).lastId > 0);
        await runs.previousDelivery(user, user, version);
        await runs.recentToolResults(user);
        let cursor = await runs.appendEvent(user, version, 'started', {});
        for (let j = 1; j <= 60; j++) {
          if (j % 10 === 0) {
            assert.equal(await runs.isCancellationRequested(user, user, version), false);
            await runs.touchTurnLease(user, user, version);
          }
          const id = await runs.appendEvent(user, version, 'answer_delta', key);
          const page = await runs.ownedEventPage(user, user, version, cursor);
          assert.equal(page.running, true);
          assert.deepEqual(page.events.map(e => e.id), [id]);
          cursor = id;
        }
        assert.equal(await runs.recordModelCharge({ bizKey: key }, { conversationId: user, json: '{}' }), true);
        await runs.ackModelCharge(key);
        const end = await runs.finishTurn(user, user, version, key.repeat(60));
        const replay = await runs.ownedEventPage(user, user, version, 0);
        assert.equal(replay.running, false);
        assert.equal(replay.events.length, 62);
        assert.equal(replay.events.at(-1).id, end.completeEventId);
        assert.equal(replay.events.filter(e => e.eventType === 'answer_delta' && JSON.parse(e.dataContent) === key).length, 60);
      }
    }));
    binding.check('5 x 20 streamed turns including full reconnect', 125000, 30000);
  });
});

test('Core D1: five users precheck and settle 100 Agent calls with retries and expired lots', async t => {
  const { D1BillingMapper } = await import('../services/core/.test-build/mappers/d1-billing-mapper.js');
  const { BillingService } = await import('../services/core/.test-build/services/billing-service.js');
  const { handleBillingRequest } = await import('../services/core/.test-build/billing.js');
  await localBudget(t, 'core', async (db, binding) => {
    const service = new BillingService(new D1BillingMapper(binding));
    const users = [1, 2, 3, 4, 5];
    await db.prepare(`INSERT INTO billing_model_price(model,input_milli_per_1k_token,output_milli_per_1k_token)
      VALUES('test-chat',50,200)`).run();
    for (const id of users) {
      await db.prepare(`INSERT INTO sys_user(id,username) VALUES(?,?)`).bind(id, `local-${id}`).run();
      await db.prepare(`INSERT INTO sys_user_points(user_id,balance) VALUES(?,100000)`).bind(id).run();
      await db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<24)
        INSERT INTO subscription_points_lot(event_key,user_id,remaining,expires_at)
        SELECT ?||':'||i,?,CASE WHEN i=1 THEN 100 ELSE 0 END,'2020-01-01' FROM seq`).bind(id,id).run();
    }
    async function call(action, body) {
      const response = await handleBillingRequest(new Request(`https://local.invalid/internal/agent/billing/${action}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }), {}, service, async () => assert.fail('unexpected interactive login'));
      assert.equal(response.status, 200);
    }
    await Promise.all(users.map(async userId => {
      for (let i = 0; i < 20; i++) {
        await call('ensure-available', { userId });
        const charge = { userId, bizType: 'agent-turn', bizKey: `test-${userId}-${i}`, model: 'test-chat',
          inputTokens: 1000, outputTokens: 1000, cachedTokens: 0 };
        await call('charge-tokens', charge);
        await call('charge-tokens', charge);
      }
      assert.equal(await service.balance(userId), 100000 - 100 - 20 * 250);
    }));
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM points_ledger').first()).n, 105);
    binding.check('100 Core prechecks, charges and duplicate deliveries', 25000, 1100);
  });
});

// Simulate one UTC day without advancing wall time or accessing any deployed service.
if (process.env.D1_ACCEPTANCE === '1') test('D1 daily hot boards: full refreshes with legacy and compact expiry', async t => {
  await localBudget(t, 'content-automation', async (db, binding) => {
    const start = Date.parse('2026-12-15T00:00:00Z');
    const { HOT_TOPIC_REFRESH_MIN_INTERVAL_MS: interval } = await import(
      '../services/content-automation/.test-build/services/hot-topics-service.js');
    assert.equal(interval * 144, 86_400_000, 'recalculate the daily refresh budget after a cadence change');
    const platforms = HOT_TOPIC_PLATFORMS;
    const repo = new D1HotTopicsMapper(binding);
    // Seed 144 full legacy boards and enough expired compact boards to saturate every drain.
    await db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<144)
      INSERT INTO hot_topic_snapshot(id,platform,fetched_at,created_at,item_count)
      SELECT i,'weibo',strftime('%Y-%m-%dT%H:%M:%fZ','2026-12-10','+'||i||' minutes'),'old',50 FROM seq`).run();
    await db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<50)
      INSERT INTO hot_topic_item(snapshot_id,platform,rank,title,normalized_title)
      SELECT s.id,s.platform,i,'legacy'||i,'legacy'||i FROM hot_topic_snapshot s CROSS JOIN seq`).run();
    await db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<4320)
      INSERT INTO hot_topic_snapshot(platform,fetched_at,created_at,items_json)
      SELECT 'weibo',strftime('%Y-%m-%dT%H:%M:%fZ','2026-12-08','+'||i||' minutes'),'old','[]' FROM seq`).run();
    const items = Array.from({ length: 50 }, (_, i) => ({ rank: i+1, title: 'item'+i, normalizedTitle: 'item'+i }));
    for (let i = 0; i < 144; i++) {
      const now = start + i * interval;
      const fetchedAt = new Date(now).toISOString();
      assert.equal(await repo.claimRefresh(fetchedAt, interval, false), true);
      for (const platform of platforms) await repo.saveSnapshot({ platform, boardName: platform, fetchedAt }, items);
      await repo.markRefreshSuccess(fetchedAt);
      await repo.pruneSnapshots(new Date(now - 48 * 3600_000).toISOString());
      assert.equal(await repo.latestSnapshotFetchedAt(), fetchedAt);
      assert.equal((await repo.latestAndBaselineSnapshots()).size, platforms.length);
      for (let minute = 1; minute < 10; minute++) {
        assert.equal(await repo.claimRefresh(new Date(now + minute * 60000).toISOString(), interval, false), false);
      }
    }
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM hot_topic_item').first()).n, 0);
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM hot_topic_snapshot').first()).n, platforms.length * 144);
    // Reserve the entire legacy cascade again in case local workerd undercounts FK writes:
    // each item has its table entry, UNIQUE constraint and two secondary indexes.
    const cascadeReserve = 144 * 50 * 4;
    binding.check('24h: 1440 claims, 144 refreshes, board views and max expiry', 250000, 60000 - cascadeReserve);
  });
});

// Complement the high-chunk mapper budget with the HTTP/queue path. Only identity,
// queue transport and the external model are simulated. Core has a separate local DB.
if (process.env.D1_ACCEPTANCE === '1') test('five-user queued HTTP chat, Core settlement and SSE resume', async t => {
  const { AgentRunService } = await import('../services/agent/.test-build/services/agent-run-service.js');
  const { handleAgentRunRequest } = await import('../services/agent/.test-build/controllers/agent-run-controller.js');
  const { runAgentRunBatch } = await import('../services/agent/.test-build/agent-run-queue.js');
  const { CoreAgentBillingMapper } = await import('../services/agent/.test-build/mappers/core-agent-billing-mapper.js');
  const { D1BillingMapper } = await import('../services/core/.test-build/mappers/d1-billing-mapper.js');
  const { BillingService } = await import('../services/core/.test-build/services/billing-service.js');
  const { handleBillingRequest } = await import('../services/core/.test-build/billing.js');
  await localBudget(t, 'core', async (core, coreMeter) => {
    const service = new BillingService(new D1BillingMapper(coreMeter));
    const billing = new CoreAgentBillingMapper({ CORE_SERVICE_URL: 'https://local.invalid', CORE_SERVICE_TOKEN: 'local-only',
      CORE_SERVICE: { fetch: request => handleBillingRequest(request, {}, service, async () => assert.fail('unexpected login')) } });
    await core.prepare(`INSERT INTO billing_model_price(model,input_milli_per_1k_token,output_milli_per_1k_token)
      VALUES('local',50,200)`).run();
    await localBudget(t, 'agent', async (db, agentMeter) => {
      const users = [1, 2, 3, 4, 5];
      const rounds = 20;
      for (const user of users) {
        await core.prepare(`INSERT INTO sys_user(id,username) VALUES(?,?)`).bind(user, `local-${user}`).run();
        await core.prepare(`INSERT INTO sys_user_points(user_id,balance) VALUES(?,100000)`).bind(user).run();
        await db.prepare(`INSERT INTO agent_conversation(id,user_id,title,status,run_version)
          VALUES(?,?,'demo','ready',0)`).bind(user,user).run();
      }
      await Promise.all(users.map(async user => {
        const runs = new AgentRunService(new D1AgentRunMapper(agentMeter), {
          async candidates() { return { managed: true, endpoints: [{ model: 'local' }] }; },
        }, billing);
        let calls = 0;
        t.mock.method(runs, 'callModel', async (_endpoints, _messages, delta) => {
          await delta(`reply-${user}-${++calls}.`);
          await delta(' Done.');
          return { model: 'local', thought: '', toolCalls: [], usage: { inputTokens: 1000, outputTokens: 1000, cachedTokens: 0 } };
        });
        const url = `https://local.invalid/api/agent/conversations/${user}/`;
        const resolveUser = async () => user;
        for (let i = 1; i <= rounds; i++) {
          const pending = [];
          const context = { waitUntil: task => pending.push(task) };
          let delivery, acks = 0;
          const stream = await handleAgentRunRequest(new Request(url + 'messages/stream', {
            method: 'POST', body: JSON.stringify({ content: `Explain item ${i}`, clientTurnId: crypto.randomUUID() }),
          }), runs, resolveUser, context, { mode: 'queue', async enqueue(body) { delivery = body; return true; } });
          assert.equal(stream.status, 200);
          assert.equal(delivery.runVersion, i);
          // On the first turn each client drops the stream immediately after acceptance.
          // The queue must still complete and the new connection must replay the turn.
          let accepted;
          if (i === 1) {
            const reader = stream.body.getReader();
            accepted = new TextDecoder().decode((await reader.read()).value);
            assert.match(accepted, /event: accepted/);
            await reader.cancel();
          }
          const message = { body: delivery, attempts: 1, ack() { acks++; }, retry() { assert.fail('unexpected retry'); } };
          await runAgentRunBatch({ queue: 'local', messages: [message] }, { runs }, context);
          await Promise.all(pending);
          assert.equal(acks, 1);
          const live = accepted ? accepted + await (await handleAgentRunRequest(
            new Request(url + `events?runVersion=${i}`), runs, resolveUser)).text() : await stream.text();
          assert.match(live, /event: accepted/);
          assert.doesNotMatch(live, /event: error/);
          assert.equal(live.match(/event: complete/g)?.length, 1);
          assert.ok(live.includes(`reply-${user}-${i}.`));
          const first = live.match(/^id: (\d+)\n/m);
          assert.ok(first);
          const resumed = await handleAgentRunRequest(new Request(url + `events?runVersion=${i}`,
            { headers: { 'last-event-id': first[1] } }), runs, resolveUser);
          assert.equal(resumed.status, 200);
          const replay = await resumed.text();
          assert.deepEqual([...replay.matchAll(/^id: (\d+)/gm)].map(m => m[1]),
            [...live.matchAll(/^id: (\d+)/gm)].slice(1).map(m => m[1]));
          assert.equal(replay.match(/event: complete/g)?.length, 1);
          const contextResponse = await handleAgentRunRequest(new Request(url + 'context'), runs, resolveUser);
          assert.equal(contextResponse.status, 200);
          assert.equal((await contextResponse.json()).data.busy, false);
        }
        assert.equal(calls, rounds);
        assert.equal(await service.balance(user), 100000 - rounds * 250);
      }));
      assert.equal((await db.prepare('SELECT COUNT(*) n FROM agent_model_charge WHERE delivered_at IS NULL').first()).n, 0);
      agentMeter.check('HTTP Agent: 100 queued turns, resumes and context views', 50000, 6000);
    });
    assert.equal((await core.prepare('SELECT COUNT(*) n FROM points_ledger').first()).n, 100);
    coreMeter.check('HTTP Core: associated checks and settlement', 5000, 1000);
  });
});
