import { toolEventsSql } from "./tool-event-sql.js";
import { visibleToolEvents } from "../services/agent-tool-projection.js";
import { recordD1Usage, type D1Binding } from "@dinqor/worker-runtime";
import { recoverStaleImageRun } from "./recover-stale-image-run.js";
import type {
  AgentConversationRepository,
  AgentMessageRecord,
  AgentWorkspaceResult,
} from "../interfaces/agent-conversation-repository.js";
import type { AgentConversationRecord } from "../interfaces/agent-run-repository.js";

const membership = `(SELECT project_id FROM agent_project_binding WHERE conversation_id=agent_conversation.id)`;
const CONVERSATION_COLUMNS = `
  id, user_id AS userId, title, status, error_message AS errorMessage,
  run_version AS runVersion, cancel_requested AS cancelRequested,
  plan_json AS planJson, share_token AS shareToken, is_pinned AS isPinned,
  last_read_at AS lastReadAt, last_completed_at AS lastCompletedAt,
  run_started_at AS runStartedAt,
  created_at AS createdAt, updated_at AS updatedAt`;

export class D1AgentConversationMapper implements AgentConversationRepository {
  constructor(private readonly db: D1Binding, private readonly historyOnly = false) {}

  rename(userId: number, conversationId: number, title: string): Promise<AgentConversationRecord | null> {
    return this.db.prepare(`UPDATE agent_conversation SET title = ?
      WHERE id = ? AND user_id = ? RETURNING ${CONVERSATION_COLUMNS}`)
      .bind(title, conversationId, userId).first<AgentConversationRecord>();
  }

  // Copy only conversation history, never approval rights, leases or execution records.
  // The private snapshot key exists only for the new branch inside this atomic batch;
  // a retried request cannot append source events to a branch that is already in use.
  private snapshot(userId: number, snapshotKey: string, archive: boolean) {
    return [
      this.db.prepare(`INSERT INTO agent_message
        (conversation_id, run_version, role, kind, tool_name, invocation_id, content, attachments_json, created_at)
        SELECT target.id, m.run_version, m.role, m.kind, m.tool_name, m.invocation_id,
          m.content, m.attachments_json, m.created_at
        FROM agent_conversation target JOIN agent_message m ON m.conversation_id = target.fork_source_id
        WHERE target.user_id = ? AND target.fork_key = ? ${archive ? "" : "AND m.id < target.fork_message_id"}
        ORDER BY m.id`).bind(userId, snapshotKey),
      // Compaction boundaries refer to message IDs, not ordinals. Match the two ordered
      // prefixes, including gaps caused by other conversations' interleaved messages.
      this.db.prepare(`WITH target AS (SELECT * FROM agent_conversation WHERE user_id = ? AND fork_key = ?),
        original AS (SELECT m.id, row_number() OVER (ORDER BY m.id) AS pos FROM agent_message m
          JOIN target ON m.conversation_id = target.fork_source_id),
        copy AS (SELECT m.id, row_number() OVER (ORDER BY m.id) AS pos FROM agent_message m
          JOIN target ON m.conversation_id = target.id)
        UPDATE agent_message AS summary SET content = json_set(content, '$.coversUntilId',
          COALESCE((SELECT MAX(copy.id) FROM original JOIN copy USING(pos)
            WHERE original.id <= json_extract(summary.content, '$.coversUntilId')), 0))
        WHERE conversation_id = (SELECT id FROM target) AND kind = 'compaction'
          AND CASE WHEN json_valid(content) THEN json_type(content, '$.coversUntilId') = 'integer' END`)
        .bind(userId, snapshotKey),
      this.db.prepare(`INSERT INTO agent_event (conversation_id, run_version, event_type, data_content, created_at)
        SELECT target.id, e.run_version, e.event_type, e.data_content, e.created_at
        FROM agent_conversation target JOIN agent_message anchor ON anchor.id = target.fork_message_id
        JOIN agent_event e ON e.conversation_id = target.fork_source_id
        WHERE target.user_id = ? AND target.fork_key = ?
        ${archive ? "" : `AND e.run_version < anchor.run_version AND e.event_type IN (${toolEventsSql})`}
        ORDER BY e.id`).bind(userId, snapshotKey),
    ];
  }

  async rewind(userId: number, conversationId: number, messageId: number): Promise<"ok" | "not_found" | "running" | "conflict"> {
    // Older clients still send the replacement to the original ID. Preserve a private
    // copy first, and decline edits that would detach an action from its receipt.
    const target = await this.db.prepare(`SELECT c.status, c.run_version AS version, m.run_version AS anchor
      FROM agent_conversation c JOIN agent_message m ON m.conversation_id = c.id
      WHERE c.id = ? AND c.user_id = ? AND m.id = ? AND m.role = 'user' AND m.kind = 'message'`)
      .bind(conversationId, userId, messageId).first<{ status: string; version: number; anchor: number | null }>();
    if (!target) return "not_found";
    if (target.status === "running" || target.status === "awaiting_approval") return "running";
    const key = `archive:${crypto.randomUUID()}`;
    const archived = `EXISTS (SELECT 1 FROM agent_conversation WHERE user_id = ? AND fork_key = ?)`;
    const outcomes = await this.db.batch([
      this.db.prepare(`INSERT INTO agent_conversation (user_id, title, status, run_version, fork_key, fork_source_id, fork_message_id)
        SELECT c.user_id, c.title, 'ready', c.run_version, ?, c.id, m.id
        FROM agent_conversation c JOIN agent_message m ON m.conversation_id = c.id
        WHERE c.id = ? AND c.user_id = ? AND c.run_version = ? AND c.status = ? AND m.id = ?
          AND NOT EXISTS (SELECT 1 FROM agent_tool_invocation WHERE conversation_id = c.id AND run_version >= COALESCE(m.run_version, 0))
          AND NOT EXISTS (SELECT 1 FROM agent_approval WHERE conversation_id = c.id AND run_version >= COALESCE(m.run_version, 0))
          AND NOT EXISTS (SELECT 1 FROM agent_event WHERE conversation_id = c.id AND run_version >= COALESCE(m.run_version, 0)
            AND (event_type GLOB 'tool_*' OR event_type GLOB 'approval_*'))`)
        .bind(key, conversationId, userId, target.version, target.status, messageId),
      ...this.snapshot(userId, key, true),
      this.db.prepare(`DELETE FROM agent_message WHERE conversation_id = ? AND id >= ? AND ${archived}`)
        .bind(conversationId, messageId, userId, key),
      this.db.prepare(`DELETE FROM agent_event WHERE conversation_id = ? AND run_version >= ? AND ${archived}`)
        .bind(conversationId, target.anchor, userId, key),
      this.db.prepare(`UPDATE agent_conversation SET status = 'ready', error_message = NULL, plan_json = NULL,
          cancel_requested = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE id = ? AND user_id = ? AND run_version = ? AND status = ? AND ${archived}`)
        .bind(conversationId, userId, target.version, target.status, userId, key),
    ]);
    return outcomes.at(-1)?.meta.changes === 1 ? "ok" : "conflict";
  }

  async fork(userId: number, conversationId: number, messageId: number, key: string, title: string): Promise<AgentConversationRecord | null> {
    const temporaryKey = `snapshot:${crypto.randomUUID()}`;
    await this.db.batch([
      this.db.prepare(`INSERT INTO agent_conversation
        (user_id, title, status, run_version, fork_key, fork_source_id, fork_message_id)
        SELECT c.user_id, ?, 'ready', c.run_version, ?, c.id, m.id
        FROM agent_conversation c JOIN agent_message m ON m.conversation_id = c.id
        WHERE c.user_id = ? AND c.id = ? AND m.id = ? AND m.role = 'user' AND m.kind = 'message'
          AND NOT EXISTS (SELECT 1 FROM agent_conversation WHERE user_id = ? AND fork_key = ?)`)
        .bind(title, temporaryKey, userId, conversationId, messageId, userId, key),
      this.db.prepare(`INSERT INTO agent_project_binding(conversation_id,project_id)
        SELECT c.id,b.project_id FROM agent_conversation c JOIN agent_project_binding b ON b.conversation_id=c.fork_source_id
        WHERE c.user_id=? AND c.fork_key=?`).bind(userId,temporaryKey),
      ...this.snapshot(userId, temporaryKey, false),
      this.db.prepare(`UPDATE agent_conversation SET fork_key = ? WHERE user_id = ? AND fork_key = ?`)
        .bind(key, userId, temporaryKey),
    ]);
    return this.db.prepare(`SELECT ${CONVERSATION_COLUMNS} FROM agent_conversation
      WHERE user_id = ? AND fork_key = ? AND fork_source_id = ? AND fork_message_id = ?`)
      .bind(userId, key, conversationId, messageId).first<AgentConversationRecord>();
  }

  async listProjects(userId: number, offset: number) {
    return (await this.db.prepare(`SELECT id,name FROM agent_project WHERE user_id=? ORDER BY id DESC LIMIT 51 OFFSET ?`)
      .bind(userId, offset).all<{id:number;name:string}>()).results;
  }

  async createProject(userId: number, name: string) {
    await this.db.prepare(`INSERT INTO agent_project(user_id,name) VALUES(?,?) ON CONFLICT(user_id,name) DO NOTHING`)
      .bind(userId,name).run();
    return this.db.prepare(`SELECT id,name FROM agent_project WHERE user_id=? AND name=?`)
      .bind(userId,name).first<{id:number;name:string}>();
  }

  async moveProject(userId: number, id: number, from: number | null, to: number | null) {
    // No intermediate unbound state; a stale tab cannot overwrite another move.
    const idle = `SELECT id FROM agent_conversation WHERE user_id=? AND id=? AND status IN ('ready','failed')`;
    const statement = to === null
      ? this.db.prepare(`DELETE FROM agent_project_binding WHERE conversation_id IN (${idle}) AND project_id=?`)
          .bind(userId,id,from)
      : this.db.prepare(`INSERT INTO agent_project_binding(conversation_id,project_id)
          SELECT ?,id FROM agent_project WHERE user_id=? AND id=? AND EXISTS(${idle})
          AND (SELECT project_id FROM agent_project_binding WHERE conversation_id=?) IS ?
          ON CONFLICT(conversation_id) DO UPDATE SET project_id=excluded.project_id`)
          .bind(id,userId,to,userId,id,id,from);
    return (await statement.run()).meta.changes === 1;
  }

  async createConversation(userId: number, title: string, projectId?: number, requestId?: string): Promise<AgentConversationRecord | null> {
    if (projectId !== undefined) {
      if (!requestId) return null;
      // A temporary key exists only within the atomic batch. Replaying a previous request
      // must never reattach a conversation the user subsequently removed or moved.
      const pending = `pending:${crypto.randomUUID()}`;
      const results = await this.db.batch([
        this.db.prepare(`INSERT INTO agent_conversation(user_id,title,run_version,project_create_key)
          SELECT user_id,?,1,? FROM agent_project WHERE id=? AND user_id=?
          AND NOT EXISTS(SELECT 1 FROM agent_conversation WHERE user_id=? AND project_create_key=?)`)
          .bind(title,pending,projectId,userId,userId,requestId),
        this.db.prepare(`INSERT INTO agent_project_binding(conversation_id,project_id)
          SELECT id,? FROM agent_conversation WHERE user_id=? AND project_create_key=?`)
          .bind(projectId,userId,pending),
        this.db.prepare(`UPDATE agent_conversation SET project_create_key=? WHERE user_id=? AND project_create_key=?`)
          .bind(requestId,userId,pending),
        this.db.prepare(`SELECT ${CONVERSATION_COLUMNS},${membership} AS projectId FROM agent_conversation
          WHERE user_id=? AND project_create_key=? AND ${membership}=? AND title=?`)
          .bind(userId,requestId,projectId,title),
      ]);
      return (results[3]?.results?.[0] as unknown as AgentConversationRecord) ?? null;
    }
    return this.db.prepare(`
      INSERT INTO agent_conversation (user_id, title, status, run_version, cancel_requested, is_pinned)
      VALUES (?, ?, 'ready', 1, 0, 0)
      RETURNING ${CONVERSATION_COLUMNS}
    `).bind(userId, title).first<AgentConversationRecord>();
  }

  async listConversations(
    userId: number,
    limit: number,
    offset: number,
    search: string | null,
    projectId?: number,
  ): Promise<AgentConversationRecord[]> {
    if (projectId !== undefined) {
      return (await this.db.prepare(`SELECT ${CONVERSATION_COLUMNS},? AS projectId FROM agent_conversation
        WHERE user_id=? AND id IN (SELECT conversation_id FROM agent_project_binding WHERE project_id=?)
        AND instr(lower(title),lower(?))>0 ORDER BY is_pinned DESC,updated_at DESC,id DESC LIMIT ? OFFSET ?`)
        .bind(projectId,userId,projectId,search ?? "",limit,offset).all<AgentConversationRecord>()).results;
    }
    const escapedSearch = search?.replace(/[!%_]/g, (character) => `!${character}`);
    const statement = search
      ? this.db.prepare(`
          SELECT ${CONVERSATION_COLUMNS},${membership} AS projectId FROM agent_conversation
          WHERE user_id = ? AND title LIKE ? ESCAPE '!'
          ORDER BY is_pinned DESC, updated_at DESC, id DESC
          LIMIT ? OFFSET ?
        `).bind(userId, `%${escapedSearch}%`, limit, offset)
      : this.db.prepare(`
          SELECT ${CONVERSATION_COLUMNS},${membership} AS projectId FROM agent_conversation
          WHERE user_id = ?
          ORDER BY is_pinned DESC, updated_at DESC, id DESC
          LIMIT ? OFFSET ?
        `).bind(userId, limit, offset);
    const rows = await statement.all<AgentConversationRecord>();
    return rows.results;
  }

  async findOwnedConversation(userId: number, conversationId: number): Promise<AgentConversationRecord | null> {
    const read = () => this.db.prepare(`
      SELECT ${CONVERSATION_COLUMNS},${membership} AS projectId, (SELECT client_turn_id FROM agent_turn
        WHERE conversation_id = agent_conversation.id AND run_version = agent_conversation.run_version) AS clientTurnId
      FROM agent_conversation WHERE id = ? AND user_id = ?
    `).bind(conversationId, userId).first<AgentConversationRecord>();
    const row = await read();
    // Normal reads can repair abandoned jobs. Frozen history must never run that writer.
    if (this.historyOnly) return row;
    return await recoverStaleImageRun(this.db, row) ? read() : row;
  }

  async listMessages(conversationId: number, userId?: number): Promise<AgentMessageRecord[]> {
    const statement = userId === undefined
      ? this.db.prepare(`
          SELECT id, conversation_id AS conversationId, run_version AS runVersion, role, kind,
                 tool_name AS toolName, invocation_id AS invocationId, content,
                 attachments_json AS attachmentsJson, created_at AS createdAt
          FROM agent_message WHERE conversation_id = ? ORDER BY id ASC
        `).bind(conversationId)
      : this.db.prepare(`
          SELECT m.id, m.conversation_id AS conversationId, m.run_version AS runVersion, m.role, m.kind,
                 m.tool_name AS toolName, m.invocation_id AS invocationId, m.content,
                 m.attachments_json AS attachmentsJson, m.created_at AS createdAt
          FROM agent_message m
          JOIN agent_conversation c ON c.id = m.conversation_id
          WHERE m.conversation_id = ? AND c.user_id = ?
          ORDER BY m.id ASC
        `).bind(conversationId, userId);
    const rows = await statement.all<AgentMessageRecord>();
    return rows.results;
  }

  async listWorkspaceResults(conversationId: number, userId?: number): Promise<AgentWorkspaceResult[]> {
    const statement = userId === undefined
      ? this.db.prepare(`
          SELECT id, run_version AS runVersion, event_type AS eventType,
            created_at AS createdAt, data_content AS dataContent
          FROM agent_event
          WHERE conversation_id = ? AND event_type IN (${toolEventsSql})
            AND json_valid(data_content)
          ORDER BY id DESC LIMIT 500
        `).bind(conversationId)
      : this.db.prepare(`
          SELECT e.id, e.run_version AS runVersion, e.event_type AS eventType,
            e.created_at AS createdAt, e.data_content AS dataContent
          FROM agent_event e
          JOIN agent_conversation c ON c.id = e.conversation_id
          WHERE e.conversation_id = ? AND c.user_id = ?
            AND e.event_type IN (${toolEventsSql})
            AND json_valid(e.data_content)
          ORDER BY e.id DESC LIMIT 500
        `).bind(conversationId, userId);
    const rows = await statement.all<AgentWorkspaceResult>();
    recordD1Usage('agent.workspace.results', rows);
    const visible = visibleToolEvents(rows.results);
    const python = visible.filter(row => JSON.parse(row.dataContent)?.tool === "run_python");
    if (!python.length || userId === undefined) return visible;
    // Only fetch compact metadata for the visible invocations, never script bodies or image bytes.
    const ids = python.map(row => [row.runVersion, JSON.parse(row.dataContent).invocationId]);
    const metadata = await this.db.prepare(`
      WITH wanted AS (SELECT json_extract(value,'$[0]') AS rv, json_extract(value,'$[1]') AS inv FROM json_each(?)),
      stages AS (SELECT e.run_version AS rv, json_extract(e.data_content,'$.invocationId') AS inv,
        e.event_type AS kind, e.id, e.data_content AS data FROM agent_event e
        JOIN agent_conversation c ON c.id=e.conversation_id
        WHERE e.conversation_id=? AND c.user_id=? AND e.event_type IN ('tool_start','tool_stage')
          AND json_valid(e.data_content) AND json_extract(e.data_content,'$.tool')='run_python'
          AND (e.run_version,json_extract(e.data_content,'$.invocationId')) IN (SELECT rv,inv FROM wanted))
      SELECT rv, inv, MAX(CASE WHEN kind='tool_start' THEN substr(json_extract(data,'$.args.purpose'),1,120) END) AS purpose,
        MAX(json_extract(data,'$.elapsedMs')) AS elapsedMs,
        MAX(CASE WHEN json_extract(data,'$.stage') IN ('failed','aborted') THEN json_extract(data,'$.previous') END) AS stage
      FROM stages GROUP BY rv,inv
    `).bind(JSON.stringify(ids), conversationId, userId).all<{rv:number;inv:string;purpose:string|null;elapsedMs:number|null;stage:string|null}>();
    recordD1Usage('agent.workspace.python', metadata);
    const traces = new Map(metadata.results.map(item => [`${item.rv}:${item.inv}`, item]));
    for (const row of python) {
      const payload = JSON.parse(row.dataContent);
      const trace = traces.get(`${row.runVersion}:${payload.invocationId}`);
      if (trace) row.dataContent = JSON.stringify({ ...payload, trace });
    }
    return visible;
  }

  async conversationExists(conversationId: number): Promise<boolean> {
    const row = await this.db.prepare(`
      SELECT 1 AS present FROM agent_conversation WHERE id = ?
    `).bind(conversationId).first<{ present: number }>();
    return row !== null;
  }

  findSharedConversation(shareToken: string): Promise<AgentConversationRecord | null> {
    return this.db.prepare(`
      SELECT ${CONVERSATION_COLUMNS} FROM agent_conversation WHERE share_token = ?
    `).bind(shareToken).first<AgentConversationRecord>();
  }

  updateReadTime(userId: number, conversationId: number, value: string): Promise<AgentConversationRecord | null> {
    return this.db.prepare(`
      UPDATE agent_conversation SET last_read_at = ?, updated_at = updated_at
      WHERE id = ? AND user_id = ? RETURNING ${CONVERSATION_COLUMNS}
    `).bind(value, conversationId, userId).first<AgentConversationRecord>();
  }

  updatePinned(userId: number, conversationId: number, pinned: boolean): Promise<AgentConversationRecord | null> {
    return this.db.prepare(`
      UPDATE agent_conversation SET is_pinned = ?, updated_at = updated_at
      WHERE id = ? AND user_id = ? RETURNING ${CONVERSATION_COLUMNS}
    `).bind(pinned ? 1 : 0, conversationId, userId).first<AgentConversationRecord>();
  }

  async enableShare(userId: number, conversationId: number, candidate: string): Promise<string | null | undefined> {
    const row = await this.db.prepare(`
      UPDATE agent_conversation SET share_token = COALESCE(share_token, ?)
      WHERE id = ? AND user_id = ? RETURNING share_token AS shareToken
    `).bind(candidate, conversationId, userId).first<{ shareToken: string | null }>();
    return row ? row.shareToken : undefined;
  }

  async disableShare(userId: number, conversationId: number): Promise<boolean> {
    const result = await this.db.prepare(`
      UPDATE agent_conversation SET share_token = NULL WHERE id = ? AND user_id = ?
    `).bind(conversationId, userId).run();
    return result.meta.changes > 0;
  }
}
