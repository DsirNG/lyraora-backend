// Minimal Cloudflare-D1-compatible shim over Node's built-in SQLite (node:sqlite),
// so the REAL D1 mappers can be exercised against an in-memory database.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

type Param = string | number | bigint | null | Uint8Array;

class Stmt {
  private db: DatabaseSync;
  readonly sql: string;
  private args: Param[];
  constructor(db: DatabaseSync, sql: string, args: Param[] = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...args: unknown[]): Stmt {
    return new Stmt(this.db, this.sql, args.map((a) => (a === undefined ? null : a)) as Param[]);
  }
  async first<T = unknown>(): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.args) as T | undefined;
    return row ?? null;
  }
  async all<T = unknown>(): Promise<{ results: T[]; success: boolean; meta: { changes: number } }> {
    const results = this.db.prepare(this.sql).all(...this.args) as T[];
    return { results, success: true, meta: { changes: 0 } };
  }
  async run() { return this.exec(); }
  exec(): { results: any[]; success: boolean; meta: { changes: number } } {
    const stmt = this.db.prepare(this.sql);
    // D1 batch() returns rows for both SELECT and writes with RETURNING.
    if (stmt.columns().length > 0) {
      const results = stmt.all(...this.args) as any[];
      return { results, success: true, meta: { changes: results.length } };
    }
    const info = stmt.run(...this.args);
    return { results: [], success: true, meta: { changes: Number(info.changes) } };
  }
}

export class TestD1 {
  readonly raw = new DatabaseSync(":memory:");
  constructor(schema: string = SCHEMA) { this.raw.exec(schema); }
  prepare(sql: string): Stmt { return new Stmt(this.raw, sql); }
  async batch(statements: Stmt[]) {
    this.raw.exec("BEGIN");
    try {
      const out = statements.map((s) => s.exec());
      this.raw.exec("COMMIT");
      return out;
    } catch (error) {
      this.raw.exec("ROLLBACK");
      throw error;
    }
  }
}

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
export const SCHEMA = `
CREATE TABLE agent_conversation (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, title TEXT, status TEXT NOT NULL DEFAULT 'ready',
  error_message TEXT, run_version INTEGER NOT NULL DEFAULT 1, cancel_requested INTEGER NOT NULL DEFAULT 0,
  plan_json TEXT, share_token TEXT, is_pinned INTEGER NOT NULL DEFAULT 0, last_read_at TEXT,
  last_completed_at TEXT, run_started_at TEXT, run_lease_at TEXT,
  created_at TEXT NOT NULL DEFAULT (${NOW}), updated_at TEXT NOT NULL DEFAULT (${NOW}));
${readFileSync(new URL("../../migrations/0025_agent_turn.sql", import.meta.url), "utf8")}
CREATE TABLE agent_message (
  id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER NOT NULL, run_version INTEGER,
  role TEXT NOT NULL, kind TEXT NOT NULL, tool_name TEXT, invocation_id TEXT, content TEXT,
  attachments_json TEXT, created_at TEXT NOT NULL DEFAULT (${NOW}));
CREATE TABLE agent_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id INTEGER NOT NULL, run_version INTEGER,
  event_type TEXT NOT NULL, data_content TEXT, created_at TEXT NOT NULL DEFAULT (${NOW}));
CREATE TABLE agent_skill (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, skill_key TEXT NOT NULL, version INTEGER NOT NULL,
  name TEXT, description TEXT, instructions TEXT, tool_names_json TEXT, source TEXT NOT NULL DEFAULT 'MANUAL',
  source_conversation_id INTEGER, status TEXT NOT NULL DEFAULT 'ACTIVE',
  created_at TEXT NOT NULL DEFAULT (${NOW}), updated_at TEXT NOT NULL DEFAULT (${NOW}));
`;
