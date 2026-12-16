/**
 * TiDB migration prototype: dialect translation + D1-semantics emulation.
 *
 * No real TiDB instance is contacted. A fake executor records the SQL the
 * adapter emits and returns scripted MySQL-shaped results (rowsAffected /
 * lastInsertId), which is exactly the boundary the production HTTP driver
 * implements. Shadow validation against the real instance is described in
 * TIDB.md and still requires credentials only the owner can create.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { translateSqliteToMysql } from "../src/mappers/tidb-sql-translator.js";
import {
  TiDBD1Binding,
  type TiDBExecutor,
  type TiDBExecutorResult,
} from "../src/mappers/tidb-d1-binding.js";
import { agentDbProvider, resolveAgentDb } from "../src/mappers/agent-db.js";

type Param = string | number | null;
type Handler = (sql: string, params: Param[]) => Partial<TiDBExecutorResult>;

class FakeExecutor implements TiDBExecutor {
  calls: Array<{ sql: string; params: Param[] }> = [];
  events: string[] = [];
  constructor(private readonly handler: Handler) {}
  async execute(sql: string, params: Param[]): Promise<TiDBExecutorResult> {
    this.calls.push({ sql, params });
    const result = this.handler(sql, params);
    return { rows: result.rows ?? [], rowsAffected: result.rowsAffected ?? 0, lastInsertId: result.lastInsertId ?? null };
  }
  async transaction<T>(work: (tx: TiDBExecutor) => Promise<T>): Promise<T> {
    this.events.push("begin");
    try {
      const value = await work(this);
      this.events.push("commit");
      return value;
    } catch (error) {
      this.events.push("rollback");
      throw error;
    }
  }
}

const placeholders = (sql: string) => (sql.match(/\?/g) ?? []).length;

// ---------------------------------------------------------------------------
// Translator: one test per dialect surface the agent actually uses.
// ---------------------------------------------------------------------------

test("strftime now becomes ISO-8601 UTC with milliseconds", () => {
  const { sql } = translateSqliteToMysql(
    "UPDATE agent_conversation SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?",
  );
  assert.match(sql, /UTC_TIMESTAMP\(3\)/);
  assert.doesNotMatch(sql, /strftime/);
  const plus = translateSqliteToMysql(
    "UPDATE agent_model_charge SET retry_after = strftime('%Y-%m-%dT%H:%M:%fZ','now','+5 minutes') WHERE model_call_id = ?",
  );
  assert.match(plus.sql, /INTERVAL 5 MINUTE/);
});

test("json_extract keeps SQLite scalar typing", () => {
  const { sql } = translateSqliteToMysql(
    "SELECT json_extract(e.data_content, '$.result.ok') = 0, json_extract(e.data_content,'$.tool') FROM agent_event e WHERE json_valid(e.data_content)",
  );
  assert.match(sql, /JSON_TYPE\(JSON_EXTRACT\(e\.data_content,'\$\.result\.ok'\)\)/);
  assert.match(sql, /WHEN 'BOOLEAN' THEN IF\(/);
  assert.match(sql, /JSON_UNQUOTE\(JSON_EXTRACT\(e\.data_content,'\$\.tool'\)\)/);
  assert.doesNotMatch(sql, /json_extract/);
});

test("instr, IS ?, GLOB, CAST, length and scalar max are rewritten", () => {
  const { sql } = translateSqliteToMysql(
    "SELECT substr(m.content, max(1, instr(lower(m.content), lower(?))-160), 520), length(m.content), CAST(json_extract(m.content,'$.id') AS TEXT) FROM agent_message m WHERE m.run_lease_owner IS ? AND m.event_type GLOB 'tool_*'",
  );
  assert.match(sql, /LOCATE\(lower\(\?\),lower\(m\.content\)\)/);
  assert.match(sql, /GREATEST\(1,/);
  assert.match(sql, /CHAR_LENGTH\(m\.content\)/);
  assert.match(sql, /cast\(.* AS CHAR\)/);
  assert.match(sql, /run_lease_owner <=> \?/);
  assert.match(sql, /event_type LIKE 'tool\\_%'/);
});

test("json_each expands via numbers join, never JSON_TABLE", () => {
  const { sql } = translateSqliteToMysql(
    "SELECT CAST(json_extract(j.value,'$.id') AS INTEGER) AS attId FROM agent_message m JOIN json_each(CASE WHEN json_valid(m.attachments_json) THEN m.attachments_json ELSE '[]' END) j WHERE j.type='object'",
  );
  assert.doesNotMatch(sql, /JSON_TABLE|json_each|LATERAL/);
  // Numbers table 0..1999 from digit cross joins, filtered by array length.
  assert.match(sql, /CROSS JOIN \(SELECT 0 AS __n UNION ALL SELECT 1 AS __n\) __d3_0\) j ON j\.__n < JSON_LENGTH\(CASE WHEN JSON_VALID\(m\.attachments_json\)/);
  assert.match(sql, /JSON_EXTRACT\(CASE WHEN JSON_VALID\(m\.attachments_json\) THEN m\.attachments_json ELSE '\[\]' END,CONCAT\('\$\[',j\.__n,'\]'\)\)/);
  assert.match(sql, /JSON_TYPE\(JSON_EXTRACT\(.*CONCAT\('\$\[',j\.__n,'\]'\)\)\)='OBJECT'/);
  assert.match(sql, /AS SIGNED\)/);
});

test("json_each with a path measures and extracts the sub-array", () => {
  const { sql } = translateSqliteToMysql(
    "SELECT json_extract(j.value,'$.position') AS position FROM target JOIN json_each(target.content,'$.items') j WHERE j.type='object'",
  );
  assert.doesNotMatch(sql, /JSON_TABLE|json_each/);
  assert.match(sql, /j\.__n < JSON_LENGTH\(target\.content,'\$\.items'\)/);
  assert.match(sql, /JSON_EXTRACT\(JSON_EXTRACT\(target\.content,'\$\.items'\),CONCAT\('\$\[',j\.__n,'\]'\)\)/);
});

test("json_each over a bound id list duplicates the parameter exactly", () => {
  const translated = translateSqliteToMysql(
    "SELECT id FROM agent_attachment WHERE +user_id = ? AND id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))",
  );
  assert.doesNotMatch(translated.sql, /JSON_TABLE|json_each/);
  assert.match(translated.sql, /cast\(JSON_EXTRACT\(\?,CONCAT\('\$\[',__tidb_each_0\.__n,'\]'\)\) AS SIGNED\)/);
  assert.match(translated.sql, /WHERE __tidb_each_0\.__n < JSON_LENGTH\(\?\)/);
  // user_id, then the JSON list twice (element + length).
  assert.deepEqual(translated.paramOrder, [0, 1, 1]);
});

test("json_each wanted CTE and task-transfer wanted alias keep param mapping", () => {
  const wanted = translateSqliteToMysql(
    "WITH wanted AS (SELECT json_extract(value,'$[0]') AS rv, json_extract(value,'$[1]') AS inv FROM json_each(?)), stages AS (SELECT e.id FROM agent_event e WHERE e.conversation_id=?) SELECT * FROM stages",
  );
  assert.doesNotMatch(wanted.sql, /JSON_TABLE|json_each/);
  assert.match(wanted.sql, /WHERE __tidb_each_0\.__n < JSON_LENGTH\(\?\) \)/);
  assert.ok(wanted.paramOrder);
  assert.equal(wanted.paramOrder[wanted.paramOrder.length - 1], 1);
  assert.ok(wanted.paramOrder.slice(0, -1).every((index) => index === 0));

  const transfer = translateSqliteToMysql(
    "SELECT 1 AS owned FROM agent_conversation c WHERE c.id=? AND c.user_id=? AND NOT EXISTS (SELECT 1 FROM json_each(?) wanted WHERE NOT EXISTS (SELECT 1 FROM agent_attachment a WHERE a.id=wanted.value AND a.user_id=c.user_id))",
  );
  assert.doesNotMatch(transfer.sql, /JSON_TABLE|json_each/);
  assert.match(transfer.sql, /WHERE wanted\.__n < JSON_LENGTH\(\?\) AND NOT EXISTS/);
  assert.match(transfer.sql, /a\.id=JSON_EXTRACT\(\?,CONCAT\('\$\[',wanted\.__n,'\]'\)\)/);
  assert.deepEqual(transfer.paramOrder, [0, 1, 2, 2]);
});

test("reused json_each alias in UNION branches resolves per branch", () => {
  const { sql } = translateSqliteToMysql(
    `SELECT json_extract(j.value,'$.position') AS position FROM target JOIN json_each(target.content,'$.items') j WHERE j.type='object'
     UNION ALL
     SELECT a.id FROM target JOIN json_each(CASE WHEN json_valid(attachments_json) THEN attachments_json ELSE '[]' END) j
       JOIN agent_attachment a ON a.id=CAST(json_extract(j.value,'$.id') AS INTEGER) AND +a.user_id=?`,
  );
  assert.doesNotMatch(sql, /JSON_TABLE|json_each/);
  assert.match(sql, /JSON_LENGTH\(target\.content,'\$\.items'\)/);
  assert.match(sql, /JSON_LENGTH\(CASE WHEN JSON_VALID\(attachments_json\)/);
  // Each branch got its own numbers table.
  assert.match(sql, /__d3_0\) j ON/);
  assert.match(sql, /__d3_1\) j ON/);
});

test("ON CONFLICT DO NOTHING keeps duplicate-as-no-op semantics", () => {
  const translated = translateSqliteToMysql(
    "INSERT INTO agent_model_charge(model_call_id, charge_json) VALUES (?, ?) ON CONFLICT(model_call_id) DO NOTHING",
  );
  assert.match(translated.sql, /ON DUPLICATE KEY UPDATE model_call_id=model_call_id/);
  assert.equal(translated.upsert, false);
});

test("conditional upsert wraps assignments in IF and captures the row id", () => {
  const translated = translateSqliteToMysql(
    `INSERT INTO agent_context_memory(user_id, conversation_id, message_id, memory_key, kind, content, tags)
     SELECT c.user_id,c.id,m.id,?,?,?,? FROM agent_conversation c JOIN agent_message m ON c.id=m.conversation_id
     WHERE c.user_id=? AND c.id=?
     ON CONFLICT(user_id, conversation_id, memory_key) DO UPDATE SET
       kind=excluded.kind, content=excluded.content, message_id=excluded.message_id,
       updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
     WHERE excluded.message_id > agent_context_memory.message_id
     RETURNING -id AS id, user_id AS userId`,
  );
  assert.equal(translated.upsert, true);
  assert.equal(translated.returning, "-id AS id, user_id AS userId");
  assert.match(translated.sql, /kind=IF\(VALUES\(message_id\) > message_id,VALUES\(kind\),kind\)/);
  assert.match(translated.sql, /id=LAST_INSERT_ID\(id\)/);
  assert.doesNotMatch(translated.sql, /excluded\.|RETURNING|ON CONFLICT/);
});

test("INSERT defaults SQLite expressed as functions are injected", () => {
  const values = translateSqliteToMysql(
    "INSERT INTO agent_message (conversation_id, run_version, role, kind, content) VALUES (?, ?, 'user', 'message', ?)",
  );
  assert.match(values.sql, /content,created_at\) VALUES \(\?, \?, 'user', 'message', \?,INSERT\(DATE_FORMAT/);
  const select = translateSqliteToMysql(
    "INSERT INTO agent_event (conversation_id, run_version, event_type, data_content) SELECT id, run_version, 'error', ? FROM agent_conversation WHERE id = ?",
  );
  assert.match(select.sql, /data_content,created_at\) SELECT id, run_version, 'error', \?,INSERT\(DATE_FORMAT.* FROM agent_conversation/);
});

test("same-table IN-subquery update/delete become joins", () => {
  const update = translateSqliteToMysql(
    `UPDATE agent_skill SET status = 'ARCHIVED' WHERE user_id = ? AND source = 'AUTO'
       AND id IN (SELECT id FROM agent_skill WHERE user_id = ? ORDER BY updated_at ASC LIMIT max((SELECT COUNT(*) FROM agent_skill WHERE user_id = ?) - ?, 0))`,
  );
  assert.match(update.sql, /UPDATE agent_skill JOIN \(SELECT id FROM agent_skill/);
  assert.match(update.sql, /__tidb_s\.id=agent_skill\.id/);
  assert.match(update.sql, /LIMIT GREATEST\(\(SELECT COUNT\(\*\)/);
  const del = translateSqliteToMysql(
    "DELETE FROM agent_context_memory WHERE id IN (SELECT id FROM agent_context_memory WHERE user_id=? ORDER BY message_id DESC LIMIT -1 OFFSET 40)",
  );
  assert.match(del.sql, /DELETE agent_context_memory FROM agent_context_memory JOIN/);
  assert.match(del.sql, /LIMIT 18446744073709551615 OFFSET 40/);
});

test("index hints, sqlite_master, MATERIALIZED and concat are rewritten", () => {
  const { sql } = translateSqliteToMysql(
    "WITH raw AS MATERIALIZED (SELECT id FROM agent_turn t INDEXED BY idx_agent_turn_pending WHERE t.dispatch_json IS NOT NULL) SELECT 'legacy-event-' || id FROM raw",
  );
  assert.match(sql, /WITH raw AS \(/);
  assert.match(sql, /USE INDEX \(idx_agent_turn_pending\)/);
  assert.match(sql, /CONCAT\('legacy-event-',id\)/);
  const probe = translateSqliteToMysql(
    "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('agent_approval')",
  );
  assert.match(probe.sql, /information_schema\.tables WHERE table_schema=DATABASE\(\) AND table_name IN/);
});

// Representative statements copied from the real mappers: translation must
// leave no SQLite-only token behind, and placeholder binding must stay
// exact via paramOrder (json_each expansion duplicates its array
// expression, so execution placeholders may outnumber the mapper's).
const MAPPER_CORPUS: string[] = [
  `INSERT INTO agent_turn (conversation_id, run_version, claim_id, client_turn_id, dispatch_json)
   SELECT id, run_version + 1, ?, ?, ? FROM agent_conversation
   WHERE id = ? AND user_id = ? AND status NOT IN ('running', 'awaiting_approval')
     AND run_version = COALESCE(?, run_version)
   ON CONFLICT(conversation_id, client_turn_id) DO NOTHING`,
  `SELECT a.user_id AS userId, a.conversation_id AS conversationId, a.id AS approvalId
   FROM agent_turn t INDEXED BY idx_agent_turn_pending
   CROSS JOIN agent_conversation c ON c.id = t.conversation_id AND c.run_version = t.run_version
   CROSS JOIN agent_tool_invocation i INDEXED BY idx_agent_tool_invocation_conversation_run
     ON i.conversation_id = t.conversation_id AND i.run_version = t.run_version
   CROSS JOIN agent_approval a ON a.invocation_id = i.invocation_id
   WHERE a.status = 'APPROVED' AND a.decided_at < ? AND i.status = 'RUNNING'
     AND json_valid(a.summary_json)
     AND COALESCE(json_extract(a.summary_json, '$.deliveryTrack'), '') <> 'local_connector'
   ORDER BY a.decided_at LIMIT 10`,
  `UPDATE agent_model_charge SET retry_after = strftime('%Y-%m-%dT%H:%M:%fZ','now','+5 minutes')
   WHERE model_call_id IN (SELECT model_call_id FROM agent_model_charge WHERE delivered_at IS NULL
     AND retry_after <= strftime('%Y-%m-%dT%H:%M:%fZ','now') ORDER BY retry_after LIMIT 20)
   RETURNING charge_json`,
  `WITH wanted AS (SELECT json_extract(value,'$[0]') AS rv, json_extract(value,'$[1]') AS inv FROM json_each(?)),
   stages AS (SELECT e.run_version AS rv, json_extract(e.data_content,'$.invocationId') AS inv
     FROM agent_event e WHERE e.conversation_id=? AND json_valid(e.data_content)
       AND json_extract(e.data_content,'$.tool')='run_python'
       AND (e.run_version,json_extract(e.data_content,'$.invocationId')) IN (SELECT rv,inv FROM wanted))
   SELECT rv, inv, MAX(json_extract(data,'$.elapsedMs')) AS elapsedMs FROM stages GROUP BY rv, inv`,
  `INSERT INTO agent_plugin_install (user_id, plugin_key, status, capabilities_json)
   VALUES (?, ?, ?, ?)
   ON CONFLICT (user_id, plugin_key) DO UPDATE SET
     status = excluded.status, capabilities_json = excluded.capabilities_json,
     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
   RETURNING id, user_id AS userId, plugin_key AS pluginKey, status`,
  `SELECT id, user_id AS userId FROM agent_attachment WHERE +user_id = ? AND id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`,
  `WITH media AS (
     SELECT json_extract(j.value,'$.position') AS position, json_extract(j.value,'$.attachmentId') AS attachmentId
     FROM snapshots JOIN json_each(snapshots.content,'$.items') j WHERE revisionRank=1 AND j.type='object'
     UNION ALL
     SELECT NULL, a.id FROM sources JOIN json_each(CASE WHEN json_valid(attachments_json) THEN attachments_json ELSE '[]' END) j
       JOIN agent_attachment a ON a.id=CAST(json_extract(j.value,'$.id') AS INTEGER) AND +a.user_id=?
       WHERE sources.kind='message' AND a.content_type LIKE 'image/%'
   ) SELECT * FROM media WHERE attachmentId IS NOT NULL LIMIT 12 OFFSET ?`,
  `UPDATE agent_tool_invocation
   SET status = CASE WHEN tool_name IN ('publish_post') OR tool_name GLOB 'mcp__*' THEN 'UNKNOWN' ELSE 'FAILED' END,
       error_message = CASE WHEN tool_name IN ('publish_post') THEN 'unknown' ELSE ? END,
       completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
   WHERE conversation_id = ? AND run_version = ? AND status = 'RUNNING'`,
];

test("mapper corpus translates without SQLite tokens or placeholder drift", () => {
  for (const original of MAPPER_CORPUS) {
    const { sql, paramOrder } = translateSqliteToMysql(original);
    assert.doesNotMatch(sql, /strftime|json_extract|json_each|json_valid\(|ON CONFLICT|RETURNING|excluded\.|INDEXED BY|sqlite_master|GLOB|instr\(|JSON_TABLE/, sql);
    assert.equal(placeholders(sql), paramOrder ? paramOrder.length : placeholders(original), sql);
    if (paramOrder) {
      assert.ok(paramOrder.every((index) => index >= 0 && index < placeholders(original)), sql);
    }
  }
});

// ---------------------------------------------------------------------------
// Adapter semantics against a fake MySQL-shaped executor.
// ---------------------------------------------------------------------------

test("insert RETURNING selects the new row by LAST_INSERT_ID in a transaction", async () => {
  const executor = new FakeExecutor((sql) =>
    sql.startsWith("INSERT")
      ? { rowsAffected: 1, lastInsertId: 42 }
      : { rows: [{ id: 42, userId: 7, title: "t" }] },
  );
  const db = new TiDBD1Binding(executor);
  const row = await db
    .prepare("INSERT INTO agent_conversation (user_id, title, status) VALUES (?, ?, 'ready') RETURNING id, user_id AS userId, title")
    .bind(7, "t")
    .first<{ id: number }>();
  assert.equal(row?.id, 42);
  assert.deepEqual(executor.events, ["begin", "commit"]);
  assert.match(executor.calls[1].sql, /SELECT id, user_id AS userId, title FROM agent_conversation WHERE id = \?/);
  assert.deepEqual(executor.calls[1].params, [42]);
});

test("duplicate insert-or-ignore reports changes 0; upsert update normalizes 2 to 1", async () => {
  const duplicate = new TiDBD1Binding(new FakeExecutor(() => ({ rowsAffected: 0 })));
  const ignored = await duplicate
    .prepare("INSERT INTO agent_model_charge(model_call_id, charge_json) VALUES (?, ?) ON CONFLICT(model_call_id) DO NOTHING")
    .bind("call-1", "{}")
    .run();
  assert.equal(ignored.meta.changes, 0);

  const executor = new FakeExecutor((sql) =>
    sql.startsWith("INSERT") ? { rowsAffected: 2, lastInsertId: 9 } : { rows: [{ id: 9, status: "INSTALLED" }] },
  );
  const db = new TiDBD1Binding(executor);
  const result = await db
    .prepare(`INSERT INTO agent_plugin_install (user_id, plugin_key, status, capabilities_json) VALUES (?, ?, ?, ?)
      ON CONFLICT (user_id, plugin_key) DO UPDATE SET status = excluded.status RETURNING id, status`)
    .bind(7, "github", "INSTALLED", "[]")
    .run();
  assert.equal(result.meta.changes, 1);
  assert.deepEqual(result.results, [{ id: 9, status: "INSTALLED" }]);
});

test("conditional update RETURNING locks, updates by key, and reports matched rows", async () => {
  const executor = new FakeExecutor((sql) => {
    if (sql.includes("FOR UPDATE")) return { rows: [{ id: 5, status: "running", run_version: 2 }] };
    if (sql.startsWith("UPDATE")) return { rowsAffected: 1 };
    return { rows: [{ runVersion: 3 }] };
  });
  const db = new TiDBD1Binding(executor);
  const result = await db
    .prepare(`UPDATE agent_conversation SET status = 'running', run_version = run_version + 1
      WHERE id = ? AND user_id = ? AND EXISTS (SELECT 1 FROM agent_turn t WHERE t.claim_id = ?)
      RETURNING run_version AS runVersion`)
    .bind(5, 7, "claim")
    .run();
  assert.equal(result.meta.changes, 1);
  assert.deepEqual(result.results, [{ runVersion: 3 }]);
  assert.match(executor.calls[0].sql, /FOR UPDATE$/);
  assert.match(executor.calls[1].sql, /WHERE id IN \(\?\)$/);
  assert.deepEqual(executor.calls[1].params, [5]);
});

test("lost race: conditional update matching nothing changes nothing", async () => {
  const executor = new FakeExecutor(() => ({ rows: [] }));
  const db = new TiDBD1Binding(executor);
  const result = await db
    .prepare("UPDATE agent_conversation SET status = 'ready' WHERE id = ? AND status = 'running' RETURNING id")
    .bind(5)
    .run();
  assert.equal(result.meta.changes, 0);
  assert.deepEqual(result.results, []);
  assert.equal(executor.calls.length, 1); // pre-select only, no UPDATE issued
});

test("repeat cancel still reports changes 1 (matched, not changed, rows)", async () => {
  const executor = new FakeExecutor((sql) =>
    sql.startsWith("SELECT") ? { rows: [{ id: 5 }] } : { rowsAffected: 0 },
  );
  const db = new TiDBD1Binding(executor);
  const result = await db
    .prepare("UPDATE agent_conversation SET cancel_requested = 1 WHERE id = ? AND user_id = ? AND run_version = ? AND status = 'running'")
    .bind(5, 7, 2)
    .run();
  assert.equal(result.meta.changes, 1);
});

test("charge claiming returns every claimed row", async () => {
  const executor = new FakeExecutor((sql) => {
    if (sql.startsWith("SELECT model_call_id FROM agent_model_charge")) {
      return { rows: [{ model_call_id: "a" }, { model_call_id: "b" }] };
    }
    if (sql.startsWith("UPDATE")) return { rowsAffected: 2 };
    return { rows: [{ charge_json: "{}" }, { charge_json: "{}" }] };
  });
  const db = new TiDBD1Binding(executor);
  const rows = await db
    .prepare(`UPDATE agent_model_charge SET retry_after = strftime('%Y-%m-%dT%H:%M:%fZ','now','+5 minutes')
      WHERE model_call_id IN (SELECT model_call_id FROM agent_model_charge WHERE delivered_at IS NULL
        AND retry_after <= strftime('%Y-%m-%dT%H:%M:%fZ','now') ORDER BY retry_after LIMIT 20)
      RETURNING charge_json`)
    .all<{ charge_json: string }>();
  assert.equal(rows.results.length, 2);
  assert.match(executor.calls[1].sql, /WHERE model_call_id IN \(\?,\?\)$/);
  assert.deepEqual(executor.calls[1].params, ["a", "b"]);
});

test("agent_turn_retire trigger is replayed on terminal conversation update", async () => {
  const executor = new FakeExecutor((sql) => {
    if (sql.startsWith("SELECT id,status,run_version FROM agent_conversation") && sql.includes("FOR UPDATE")) {
      return { rows: [{ id: 5, status: "running", run_version: 2 }] };
    }
    if (sql.startsWith("SELECT id,status,run_version FROM agent_conversation")) {
      return { rows: [{ id: 5, status: "ready", run_version: 2 }] };
    }
    return { rowsAffected: 1 };
  });
  const db = new TiDBD1Binding(executor);
  await db
    .prepare("UPDATE agent_conversation SET status = 'ready', cancel_requested = 0 WHERE id = ? AND run_version = ? AND status = 'running'")
    .bind(5, 2)
    .run();
  const retire = executor.calls.find((call) => call.sql.startsWith("UPDATE agent_turn"));
  assert.ok(retire, "expected agent_turn retire update");
  assert.deepEqual(retire.params, [5, 2]);
});

test("agent_interrupted_tool_event trigger inserts the tool_unknown event", async () => {
  const executor = new FakeExecutor((sql) => {
    if (sql.includes("FOR UPDATE")) {
      return {
        rows: [{
          id: 11, status: "RUNNING", conversation_id: 5, run_version: 2,
          invocation_id: "inv-1", tool_name: "publish_post", transition_token: null,
        }],
      };
    }
    if (sql.startsWith("SELECT id,status,error_message")) {
      return { rows: [{ id: 11, status: "UNKNOWN", error_message: "unknown", transition_token: null }] };
    }
    return { rowsAffected: 1 };
  });
  const db = new TiDBD1Binding(executor);
  await db
    .prepare(`UPDATE agent_tool_invocation
      SET status = CASE WHEN tool_name IN ('publish_post') THEN 'UNKNOWN' ELSE 'FAILED' END,
          error_message = ?
      WHERE conversation_id = ? AND run_version = ? AND status = 'RUNNING'`)
    .bind("failed", 5, 2)
    .run();
  const event = executor.calls.find((call) => call.sql.startsWith("INSERT INTO agent_event"));
  assert.ok(event, "expected tool_unknown event insert");
  assert.deepEqual(JSON.parse(String(event.params[2])), {
    invocationId: "inv-1", tool: "publish_post", error: "unknown",
  });
});

test("deleting a conversation cascades to the same children as D1", async () => {
  const executor = new FakeExecutor((sql) =>
    sql.startsWith("SELECT id FROM agent_conversation") ? { rows: [{ id: 5 }] } : { rowsAffected: 1 },
  );
  const db = new TiDBD1Binding(executor);
  await db.prepare("DELETE FROM agent_conversation WHERE id = ? AND user_id = ?").bind(5, 7).run();
  const deletes = executor.calls.filter((call) => call.sql.startsWith("DELETE")).map((call) => call.sql);
  assert.equal(deletes.length, 8); // 7 cascade children + the conversation
  assert.match(deletes[deletes.length - 1], /^DELETE FROM agent_conversation/);
  assert.ok(deletes.some((sql) => sql.startsWith("DELETE FROM agent_message")));
  assert.ok(deletes.some((sql) => sql.startsWith("DELETE FROM agent_turn")));
});

test("batch is one transaction and rolls back on failure", async () => {
  const executor = new FakeExecutor((sql) => {
    if (sql.includes("agent_event")) throw new Error("boom");
    return { rowsAffected: 1, lastInsertId: 1 };
  });
  const db = new TiDBD1Binding(executor);
  await assert.rejects(
    db.batch([
      db.prepare("INSERT INTO agent_message (conversation_id, role, kind, content) VALUES (?, 'user', 'message', ?)").bind(5, "hi"),
      db.prepare("INSERT INTO agent_event (conversation_id, run_version, event_type, data_content) VALUES (?, ?, 'x', ?)").bind(5, 1, "{}"),
    ]),
    /boom/,
  );
  assert.deepEqual(executor.events, ["begin", "rollback"]);
});

test("LIMIT subquery expression is evaluated and bound as an integer", async () => {
  const executor = new FakeExecutor((sql) => {
    if (sql.startsWith("SELECT GREATEST")) return { rows: [{ __tidb_limit: 3 }] };
    if (sql.startsWith("SELECT id FROM agent_skill")) return { rows: [{ id: 1 }, { id: 2 }, { id: 3 }] };
    return { rowsAffected: 3 };
  });
  const db = new TiDBD1Binding(executor);
  const result = await db
    .prepare(`UPDATE agent_skill SET status = 'ARCHIVED' WHERE user_id = ? AND source = 'AUTO'
      AND id IN (SELECT id FROM agent_skill WHERE user_id = ? ORDER BY updated_at ASC
        LIMIT max((SELECT COUNT(*) FROM agent_skill WHERE user_id = ?) - ?, 0))`)
    .bind(7, 7, 7, 19)
    .run();
  assert.equal(result.meta.changes, 3);
  const update = executor.calls.find((call) => call.sql.startsWith("UPDATE agent_skill JOIN"));
  assert.ok(update);
  assert.match(update.sql, /LIMIT \?\)/);
  assert.deepEqual(update.params, [7, 3, 7]); // derived-table order: subquery user, limit, outer user
});

test("adapter binds duplicated json_each parameters in execution order", async () => {
  const executor = new FakeExecutor(() => ({ rows: [{ id: 1 }] }));
  const db = new TiDBD1Binding(executor);
  await db
    .prepare("SELECT id FROM agent_attachment WHERE +user_id = ? AND id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))")
    .bind(7, "[1,2,3]")
    .all();
  assert.deepEqual(executor.calls[0].params, [7, "[1,2,3]", "[1,2,3]"]);
  assert.doesNotMatch(executor.calls[0].sql, /JSON_TABLE|json_each/);
});

// ---------------------------------------------------------------------------
// Provider selection.
// ---------------------------------------------------------------------------

test("provider defaults to D1 and rejects unknown values", () => {
  const fakeDb = { prepare() { throw new Error("unused"); }, async batch() { return []; } };
  assert.equal(agentDbProvider({ DB: fakeDb as never }), "d1");
  assert.equal(resolveAgentDb({ DB: fakeDb as never }), fakeDb);
  assert.throws(() => agentDbProvider({ DB: fakeDb as never, AGENT_DB_PROVIDER: "postgres" }), /Unsupported/);
});

test("tidb provider requires secrets and never falls back silently", () => {
  const fakeDb = { prepare() { throw new Error("unused"); }, async batch() { return []; } };
  assert.throws(
    () => resolveAgentDb({ DB: fakeDb as never, AGENT_DB_PROVIDER: "tidb" }),
    /requires TIDB_DATABASE_URL or TIDB_HOST/,
  );
  const binding = resolveAgentDb({
    DB: fakeDb as never,
    AGENT_DB_PROVIDER: "tidb",
    TIDB_HOST: "gateway01.ap-southeast-1.prod.aws.tidbcloud.com",
    TIDB_USERNAME: "example.root",
    TIDB_PASSWORD: "not-a-real-password",
    TIDB_DATABASE: "dinqorai_agent",
  });
  assert.ok(binding instanceof TiDBD1Binding);
});
