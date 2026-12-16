import { connect } from "@tidbcloud/serverless";
import type { D1Binding, D1PreparedStatement, D1Result } from "@dinqor/worker-runtime";
import {
  AGENT_TABLE_PRIMARY_KEYS,
  ISO_NOW_SQL,
  countPlaceholders,
  findTopLevelKeyword,
  matchingParen,
  splitTopLevel,
  translateExpression,
  translateSqliteToMysql,
  type TranslatedStatement,
} from "./tidb-sql-translator.js";

/**
 * TiDB-backed implementation of the D1 binding interface the agent mappers
 * already depend on. Selecting it is a deployment decision
 * (AGENT_DB_PROVIDER=tidb); mapper code, interfaces and SQL stay untouched.
 *
 * Beyond dialect translation (tidb-sql-translator.ts) this adapter emulates
 * the D1/SQLite semantics TiDB cannot express directly, each inside one
 * interactive transaction so atomicity matches D1 batch():
 *
 * - RETURNING: pre-select matched primary keys FOR UPDATE, write, then
 *   SELECT the returning columns by key (insert/upsert via LAST_INSERT_ID).
 * - meta.changes: SQLite counts matched rows; MySQL rowsAffected counts
 *   changed rows. Conditional updates that set a column to its current
 *   value (e.g. repeat cancel) must still report 1, so updates report the
 *   pre-selected matched count. Upsert rowsAffected 2 (updated) is
 *   normalized to 1.
 * - Triggers: TiDB has no triggers. agent_turn_retire and
 *   agent_interrupted_tool_event are replayed from pre/post row images.
 * - FK cascades: the baseline schema declares no foreign keys (TiDB FK
 *   support is experimental and adds write cost); deleting a conversation
 *   or message deletes the same children SQLite ON DELETE CASCADE would.
 */

export interface TiDBExecutorResult {
  rows: Array<Record<string, unknown>>;
  rowsAffected: number;
  lastInsertId: number | null;
}

/** Minimal execution surface; tests inject a fake, production uses HTTP. */
export interface TiDBExecutor {
  execute(sql: string, params: Array<string | number | null>): Promise<TiDBExecutorResult>;
  transaction<T>(work: (tx: TiDBExecutor) => Promise<T>): Promise<T>;
}

export interface TiDBConnectionConfig {
  host?: string;
  username?: string;
  password?: string;
  database?: string;
  url?: string;
}

/**
 * Production executor over the TiDB Cloud serverless HTTP driver.
 * BIGINT/DECIMAL are decoded to number so ids and COUNT(*) keep the types
 * D1 returned (exact while values stay below 2^53, as SQLite ids do here).
 */
export function createTiDBExecutor(config: TiDBConnectionConfig): TiDBExecutor {
  const connection = connect({
    ...(config.url
      ? { url: config.url }
      : { host: config.host, username: config.username, password: config.password, database: config.database }),
    fullResult: true,
    decoders: {
      BIGINT: (value: string) => Number(value),
      "UNSIGNED BIGINT": (value: string) => Number(value),
      DECIMAL: (value: string) => Number(value),
    },
  });
  const wrap = (client: {
    execute(sql: string, args?: Array<string | number | null>, options?: { fullResult: true }): Promise<unknown>;
  }): TiDBExecutor => ({
    async execute(sql, params) {
      const result = (await client.execute(sql, params, { fullResult: true })) as {
        rows: Array<Record<string, unknown>> | null;
        rowsAffected: number | null;
        lastInsertId: string | null;
      };
      return {
        rows: result.rows ?? [],
        rowsAffected: result.rowsAffected ?? 0,
        lastInsertId: result.lastInsertId === null ? null : Number(result.lastInsertId),
      };
    },
    async transaction(work) {
      const tx = await connection.begin();
      try {
        const value = await work(wrap(tx));
        await tx.commit();
        return value;
      } catch (error) {
        await tx.rollback().catch(() => undefined);
        throw error;
      }
    },
  });
  return wrap(connection);
}

type Param = string | number | null;

/** Tables whose status transitions fire a SQLite trigger in D1. */
const TRIGGER_TABLES = new Set(["agent_conversation", "agent_tool_invocation"]);

/** ON DELETE CASCADE children, mirroring the D1 schema. */
const CASCADE_CHILDREN: Record<string, Array<{ table: string; column: string }>> = {
  agent_conversation: [
    { table: "agent_context_memory", column: "conversation_id" },
    { table: "agent_approval", column: "conversation_id" },
    { table: "agent_image_http_trace", column: "conversation_id" },
    { table: "agent_project_binding", column: "conversation_id" },
    { table: "agent_turn", column: "conversation_id" },
    { table: "agent_event", column: "conversation_id" },
    { table: "agent_message", column: "conversation_id" },
  ],
  agent_message: [{ table: "agent_context_memory", column: "message_id" }],
};

interface PreparedWork {
  statement: TranslatedStatement;
  params: Param[];
}

export class TiDBD1Binding implements D1Binding {
  constructor(private readonly executor: TiDBExecutor) {}

  prepare(query: string): D1PreparedStatement {
    return new TiDBPreparedStatement(this, query, []);
  }

  async batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    const work = statements.map((statement) => {
      if (!(statement instanceof TiDBPreparedStatement)) {
        throw new Error("TiDB batch received a statement from another binding");
      }
      return statement.work();
    });
    if (work.every(({ statement }) => statement.kind === "select")) {
      const results: D1Result[] = [];
      for (const item of work) results.push(await this.executeOne(this.executor, item));
      return results;
    }
    // D1 batch() is one atomic transaction; keep that guarantee on TiDB.
    return this.executor.transaction(async (tx) => {
      const results: D1Result[] = [];
      for (const item of work) results.push(await this.executeOne(tx, item));
      return results;
    });
  }

  /** Execute one statement, opening a transaction when emulation needs it. */
  async runOne(item: PreparedWork): Promise<D1Result> {
    const { statement } = item;
    const needsTransaction =
      statement.returning !== null ||
      statement.kind === "update" ||
      (statement.kind === "delete" && statement.table !== null && statement.table in CASCADE_CHILDREN);
    if (!needsTransaction) return this.executeOne(this.executor, item);
    return this.executor.transaction((tx) => this.executeOne(tx, item));
  }

  private async executeOne(executor: TiDBExecutor, item: PreparedWork): Promise<D1Result> {
    const { statement, params } = item;
    // Restructured statements (same-table join) bind in execution order;
    // pre-selection below keeps using the mapper's original order.
    const execParams = statement.paramOrder
      ? statement.paramOrder.map((index) => params[index] ?? null)
      : params;
    const { sql, params: boundParams } = await this.resolveLimitExpression(executor, statement.sql, execParams);
    switch (statement.kind) {
      case "select": {
        const { rows } = await executor.execute(sql, boundParams);
        return { success: true, meta: { changes: 0 }, results: rows };
      }
      case "insert":
        return this.executeInsert(executor, statement, sql, boundParams);
      case "update":
        return this.executeUpdate(executor, statement, sql, boundParams, params);
      case "delete":
        return this.executeDelete(executor, statement, sql, boundParams, params);
      default: {
        const { rows, rowsAffected } = await executor.execute(sql, boundParams);
        return { success: true, meta: { changes: rowsAffected }, results: rows };
      }
    }
  }

  /**
   * MySQL forbids subqueries in LIMIT. The agent evicts rows with
   * LIMIT GREATEST((SELECT COUNT(*) ...) - N, 0); evaluate that scalar in
   * the same transaction and bind it as a plain integer parameter.
   */
  private async resolveLimitExpression(
    executor: TiDBExecutor,
    sql: string,
    params: Param[],
  ): Promise<{ sql: string; params: Param[] }> {
    const limitAt = findTopLevelKeyword(sql, "LIMIT");
    // The expression may sit inside a derived table, so search everywhere.
    const match = /\bLIMIT\s+(GREATEST|LEAST)\s*\(/i.exec(sql);
    if (!match || !/\(\s*SELECT\b/i.test(sql.slice(match.index))) return { sql, params };
    void limitAt;
    const open = match.index + match[0].length - 1;
    const close = matchingParen(sql, open);
    const expression = sql.slice(match.index + "LIMIT".length, close + 1).trim();
    const before = sql.slice(0, match.index);
    const paramOffset = countPlaceholders(before);
    const exprParams = params.slice(paramOffset, paramOffset + countPlaceholders(expression));
    const { rows } = await executor.execute(`SELECT ${expression} AS __tidb_limit`, exprParams);
    const value = Math.max(0, Math.trunc(Number(rows[0]?.__tidb_limit ?? 0)));
    return {
      sql: `${before}LIMIT ?${sql.slice(close + 1)}`,
      params: [...params.slice(0, paramOffset), value, ...params.slice(paramOffset + exprParams.length)],
    };
  }

  private async executeInsert(
    executor: TiDBExecutor,
    statement: TranslatedStatement,
    sql: string,
    params: Param[],
  ): Promise<D1Result> {
    const { rowsAffected, lastInsertId } = await executor.execute(sql, params);
    // ON DUPLICATE KEY UPDATE reports 2 for an updated row; SQLite reports 1.
    const changes = statement.upsert ? Math.min(rowsAffected, 1) : rowsAffected;
    if (!statement.returning || !statement.table) {
      return { success: true, meta: { changes }, results: [] };
    }
    if (rowsAffected === 0 || lastInsertId === null || lastInsertId === 0) {
      return { success: true, meta: { changes: 0 }, results: [] };
    }
    if (rowsAffected > 1 && !statement.upsert) {
      throw new Error("Multi-row INSERT ... RETURNING is not supported by the TiDB adapter");
    }
    const pk = AGENT_TABLE_PRIMARY_KEYS[statement.table]?.[0] ?? "id";
    const { rows } = await executor.execute(
      `SELECT ${statement.returning} FROM ${statement.table} WHERE ${pk} = ?`,
      [lastInsertId],
    );
    return { success: true, meta: { changes }, results: rows };
  }

  private async executeUpdate(
    executor: TiDBExecutor,
    statement: TranslatedStatement,
    sql: string,
    execParams: Param[],
    params: Param[],
  ): Promise<D1Result> {
    const table = statement.table ?? "";
    if (statement.cte || !AGENT_TABLE_PRIMARY_KEYS[table]) {
      const { rowsAffected } = await executor.execute(sql, execParams);
      return { success: true, meta: { changes: rowsAffected }, results: [] };
    }
    const pk = AGENT_TABLE_PRIMARY_KEYS[table];
    const triggerTable = TRIGGER_TABLES.has(table) && statement.setsStatus;
    const whereParams = params.slice(statement.setParamCount);
    const fields = triggerTable
      ? table === "agent_conversation"
        ? "id,status,run_version"
        : "id,status,conversation_id,run_version,invocation_id,tool_name,transition_token"
      : pk.join(",");
    const before = await executor.execute(
      `SELECT ${fields} FROM ${table}${statement.whereClause ? ` WHERE ${statement.whereClause}` : ""} FOR UPDATE`,
      whereParams,
    );
    const matched = before.rows;
    if (matched.length === 0) {
      // Still execute nothing: a conditional update that matches no row is a
      // no-op, and skipping it preserves the lost-race signal (changes 0).
      return { success: true, meta: { changes: 0 }, results: [] };
    }
    if (statement.returning) {
      // Rewrite to a primary-key update: matched rows are locked, so the
      // original predicate cannot change underneath us, and re-evaluating it
      // could claim different rows (e.g. LIMIT 20 charge claiming).
      const setAt = findTopLevelKeyword(sql, "SET");
      const whereAt = findTopLevelKeyword(sql, "WHERE");
      const head = sql.slice(0, whereAt >= 0 ? whereAt : sql.length).trimEnd();
      void setAt;
      const ids = matched.map((row) => row[pk[0]] as Param);
      const keyCondition =
        pk.length === 1
          ? `${pk[0]} IN (${ids.map(() => "?").join(",")})`
          : `(${pk.join(",")}) IN (${matched.map(() => `(${pk.map(() => "?").join(",")})`).join(",")})`;
      const keyParams = pk.length === 1 ? ids : matched.flatMap((row) => pk.map((c) => row[c] as Param));
      await executor.execute(`${head} WHERE ${keyCondition}`, [
        ...params.slice(0, statement.setParamCount),
        ...keyParams,
      ]);
    } else {
      await executor.execute(sql, execParams);
    }
    if (triggerTable) await this.replayTrigger(executor, table, matched);
    let results: Array<Record<string, unknown>> = [];
    if (statement.returning) {
      const ids = matched.map((row) => row[pk[0]] as Param);
      const keyCondition =
        pk.length === 1
          ? `${pk[0]} IN (${ids.map(() => "?").join(",")})`
          : `(${pk.join(",")}) IN (${matched.map(() => `(${pk.map(() => "?").join(",")})`).join(",")})`;
      const keyParams = pk.length === 1 ? ids : matched.flatMap((row) => pk.map((c) => row[c] as Param));
      results = (
        await executor.execute(
          `SELECT ${statement.returning} FROM ${table} WHERE ${keyCondition}`,
          keyParams,
        )
      ).rows;
    }
    return { success: true, meta: { changes: matched.length }, results };
  }

  /** Replay agent_turn_retire / agent_interrupted_tool_event after an update. */
  private async replayTrigger(
    executor: TiDBExecutor,
    table: string,
    before: Array<Record<string, unknown>>,
  ): Promise<void> {
    const ids = before.map((row) => row.id as Param);
    const after = (
      await executor.execute(
        table === "agent_conversation"
          ? `SELECT id,status,run_version FROM agent_conversation WHERE id IN (${ids.map(() => "?").join(",")})`
          : `SELECT id,status,error_message,transition_token FROM agent_tool_invocation WHERE id IN (${ids.map(() => "?").join(",")})`,
        ids,
      )
    ).rows;
    const afterById = new Map(after.map((row) => [row.id, row]));
    for (const oldRow of before) {
      const newRow = afterById.get(oldRow.id);
      if (!newRow) continue;
      if (table === "agent_conversation") {
        const wasActive = oldRow.status === "running" || oldRow.status === "awaiting_approval";
        const isTerminal = newRow.status === "ready" || newRow.status === "failed";
        if (wasActive && isTerminal) {
          await executor.execute(
            "UPDATE agent_turn SET batch_json=NULL,dispatch_json=NULL WHERE conversation_id=? AND run_version=?",
            [oldRow.id as Param, oldRow.run_version as Param],
          );
        }
      } else {
        const tokenUnchanged = (oldRow.transition_token ?? null) === (newRow.transition_token ?? null);
        if (oldRow.status === "RUNNING" && newRow.status === "UNKNOWN" && tokenUnchanged) {
          await executor.execute(
            `INSERT INTO agent_event (conversation_id,run_version,event_type,data_content,created_at)
             VALUES (?,?, 'tool_unknown', ?, ${ISO_NOW_SQL})`,
            [
              oldRow.conversation_id as Param,
              oldRow.run_version as Param,
              JSON.stringify({
                invocationId: oldRow.invocation_id,
                tool: oldRow.tool_name,
                error: newRow.error_message ?? null,
              }),
            ],
          );
        }
      }
    }
  }

  private async executeDelete(
    executor: TiDBExecutor,
    statement: TranslatedStatement,
    sql: string,
    execParams: Param[],
    params: Param[],
  ): Promise<D1Result> {
    const table = statement.table ?? "";
    const children = CASCADE_CHILDREN[table];
    if (children && !statement.cte) {
      const pk = AGENT_TABLE_PRIMARY_KEYS[table][0];
      const matched = await executor.execute(
        `SELECT ${pk} FROM ${table}${statement.whereClause ? ` WHERE ${statement.whereClause}` : ""} FOR UPDATE`,
        params,
      );
      const ids = matched.rows.map((row) => row[pk] as Param);
      if (ids.length > 0) {
        for (const child of children) {
          await executor.execute(
            `DELETE FROM ${child.table} WHERE ${child.column} IN (${ids.map(() => "?").join(",")})`,
            ids,
          );
        }
      }
    }
    const { rowsAffected } = await executor.execute(sql, execParams);
    return { success: true, meta: { changes: rowsAffected }, results: [] };
  }
}

class TiDBPreparedStatement implements D1PreparedStatement {
  constructor(
    private readonly binding: TiDBD1Binding,
    private readonly query: string,
    private readonly params: Param[],
  ) {}

  bind(...values: Array<string | number | null>): D1PreparedStatement {
    return new TiDBPreparedStatement(
      this.binding,
      this.query,
      values.map((value) => (value === undefined ? null : value)),
    );
  }

  work(): PreparedWork {
    return { statement: translateSqliteToMysql(this.query), params: this.params };
  }

  async first<T = Record<string, unknown>>(columnName?: string): Promise<T | null> {
    const result = await this.binding.runOne(this.work());
    const row = result.results?.[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return (columnName ? row[columnName] : row) as T;
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[]; meta: { rows_read?: number; rows_written?: number } }> {
    const result = await this.binding.runOne(this.work());
    // TiDB does not report per-statement row counts over HTTP; leaving the
    // D1 usage stats empty keeps recordD1Usage a no-op in TiDB mode.
    return { results: (result.results ?? []) as T[], meta: {} };
  }

  async run(): Promise<D1Result> {
    return this.binding.runOne(this.work());
  }
}

// Re-exported for tests and for the shadow-validation tooling described in
// TIDB.md, which diffs translated SQL against the D1 originals.
export { translateExpression, splitTopLevel };
