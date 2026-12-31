import { currentInstructions } from "./agent-steering-sql.js";
import { toolEventsSql } from "./tool-event-sql.js";
import { boundedToolEntries, journalResult, projectToolEvent, visibleToolEvents } from "../services/agent-tool-projection.js";
import type { AgentTurnCharge } from "../interfaces/agent-billing-port.js";
import type { AgentApprovalMessage, AgentTurnMessage } from "../agent-run-dispatcher.js";
import { recordD1Usage, type D1Binding } from "@dinqor/worker-runtime";
import { interruptedToolUpdate, recoverStaleImageRun } from "./recover-stale-image-run.js";
import { formatCompactionDisplay, parseCompactionContent } from "../services/agent-compaction.js";
import type {
  AgentActionReceipt,
  AgentConversationRecord,
  AgentRunEvent,
  AgentRunMessage,
  AgentSpecialMessageKind,
  AgentToolInvocationFinishInput,
  AgentToolInvocationStartInput,
  AgentTurnClaim,
  AgentTurnRepository,
} from "../interfaces/agent-run-repository.js";

const leaseCutoff = () => new Date(Date.now() - 90_000).toISOString();

// Active chats usually have a message among the newest rowids. Limit the primary-key
// probe to 32 ids; older chats fall back to their own covering index. Both paths
// include all message kinds and share the statement snapshot for the compaction guard.
const latestMessageIdSql = `COALESCE(
  (SELECT id FROM agent_message NOT INDEXED
    WHERE id > (SELECT MAX(id) FROM agent_message) - 32 AND conversation_id=c.id
    ORDER BY id DESC LIMIT 1),
  (SELECT MAX(id) FROM agent_message WHERE conversation_id=c.id))`;

const CONVERSATION_COLUMNS = `
  id, user_id AS userId, title, status, error_message AS errorMessage,
  run_version AS runVersion, cancel_requested AS cancelRequested,
  plan_json AS planJson, share_token AS shareToken, is_pinned AS isPinned,
  last_read_at AS lastReadAt, last_completed_at AS lastCompletedAt,
  run_started_at AS runStartedAt,
  created_at AS createdAt, updated_at AS updatedAt`;

export class D1AgentRunMapper implements AgentTurnRepository {
  constructor(private readonly db: D1Binding, private readonly owner: string | null = null,
    private readonly imageTask = false) {}

  /** Durable image child tasks have an independent lifetime and invocation identity. */
  static forImageTask(db: D1Binding) { return new D1AgentRunMapper(db, null, true); }

  withLease(owner: string): D1AgentRunMapper {
    return new D1AgentRunMapper(this.db, owner);
  }

  async findOwnedConversation(userId: number, conversationId: number): Promise<AgentConversationRecord | null> {
    const read = () => this.db.prepare(`
      SELECT ${CONVERSATION_COLUMNS} FROM agent_conversation WHERE id = ? AND user_id = ?
    `).bind(conversationId, userId).first<AgentConversationRecord>();
    const row = await read();
    return await recoverStaleImageRun(this.db, row) ? read() : row;
  }

  async steerTurn(userId: number, conversationId: number, runVersion: number, key: string, content: string) {
    const token = "steer:" + key;
    // A retry can observe its original acknowledgement, even if completion won the next race.
    const [, result] = await this.db.batch([
      this.db.prepare(`INSERT OR IGNORE INTO agent_message
        (conversation_id, run_version, role, kind, invocation_id, content, attachments_json)
        SELECT id, run_version, 'user', 'message', ?, ?, '[]' FROM agent_conversation c
        WHERE id=? AND user_id=? AND run_version=? AND status='running' AND cancel_requested=0
          AND NOT EXISTS (SELECT 1 FROM agent_approval WHERE conversation_id=c.id AND run_version=c.run_version)
          AND (SELECT COUNT(*) FROM agent_message WHERE conversation_id=c.id AND run_version=c.run_version
            AND kind='message' AND invocation_id GLOB 'steer:*') < 12
          AND NOT EXISTS (SELECT 1 FROM agent_message WHERE conversation_id=c.id AND run_version=c.run_version
            AND kind='message' AND invocation_id=?)`).bind(token, content, conversationId, userId, runVersion, token),
      this.db.prepare(`SELECT m.id FROM agent_message m JOIN agent_conversation c ON c.id=m.conversation_id
        WHERE c.user_id=? AND m.conversation_id=? AND m.run_version=? AND m.kind='message'
          AND m.role='user' AND m.invocation_id=? AND m.content=?`).bind(userId, conversationId, runVersion, token, content),
    ]);
    const id = result.results?.[0]?.id;
    return typeof id === "number" ? id : null;
  }

  async steeringVersion(userId: number, conversationId: number, runVersion: number) {
    const row = await this.db.prepare(`SELECT MAX(m.id) AS revision FROM agent_message m
      JOIN agent_conversation c ON c.id=m.conversation_id WHERE c.user_id=? AND m.conversation_id=?
        AND m.run_version=? AND m.kind='message' AND m.invocation_id GLOB 'steer:*'`)
      .bind(userId, conversationId, runVersion).first<{revision:number|null}>();
    return row?.revision ?? 0;
  }

  async claimTurn(
    userId: number,
    conversationId: number,
    content: string,
    attachments: unknown[],
    options: AgentTurnClaim = {},
  ): Promise<number | null> {
    // Only rows created by this attempt may authorize subsequent statements. Concurrent
    // losers and retries of a committed clientTurnId cannot attach to the winner's turn.
    const claim = crypto.randomUUID();
    const edit = options.editMessageId;
    // Only the committed winner may truncate. Keep receipts, billing and stored media intact.
    const committed = `EXISTS (SELECT 1 FROM agent_turn t JOIN agent_conversation c ON c.id = t.conversation_id
      AND c.run_version = t.run_version WHERE t.claim_id = ? AND c.id = ?)`;
    const batch = await this.db.batch([
      this.db.prepare(`INSERT INTO agent_turn (conversation_id, run_version, claim_id, client_turn_id, dispatch_json)
        SELECT id, run_version + 1, ?, ?, ? FROM agent_conversation
        WHERE id = ? AND user_id = ? AND status NOT IN ('running', 'awaiting_approval')
          AND run_version = COALESCE(?, run_version)
          ${edit === undefined ? "" : `AND EXISTS (SELECT 1 FROM agent_message m WHERE m.id = ?
            AND m.conversation_id = agent_conversation.id AND m.role = 'user' AND m.kind = 'message'
            AND m.run_version IS NOT NULL AND m.run_version <= agent_conversation.run_version)`}
        ON CONFLICT(conversation_id, client_turn_id) DO NOTHING`)
        .bind(claim, options.clientTurnId ?? null, options.dispatch ? JSON.stringify(options.dispatch) : null,
          conversationId, userId, options.expectedVersion ?? null, ...(edit === undefined ? [] : [edit])),
      this.db.prepare(`INSERT INTO agent_message (conversation_id, run_version, role, kind, content, attachments_json)
        SELECT conversation_id, run_version, 'user', 'message', ?, ? FROM agent_turn WHERE claim_id = ?`)
        .bind(content, JSON.stringify(attachments), claim),
      this.db.prepare(`UPDATE agent_conversation SET status = 'running', error_message = NULL, cancel_requested = 0,
          ${edit === undefined ? "" : "plan_json = NULL,"}
          run_version = run_version + 1, run_started_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
          run_lease_at = NULL, run_lease_owner = NULL, run_lease_generation = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = ? AND user_id = ? AND EXISTS (
          SELECT 1 FROM agent_turn t JOIN agent_message m USING(conversation_id, run_version)
          WHERE t.claim_id = ? AND m.role = 'user' AND m.kind = 'message')
        RETURNING run_version AS runVersion`).bind(conversationId, userId, claim),
      ...(edit === undefined ? [] : [
        this.db.prepare(`DELETE FROM agent_event WHERE conversation_id = ? AND run_version >=
          (SELECT run_version FROM agent_message WHERE conversation_id = ? AND id = ?) AND ${committed}`)
          .bind(conversationId, conversationId, edit, claim, conversationId),
        this.db.prepare(`DELETE FROM agent_message WHERE conversation_id = ? AND id >= ? AND id <
          (SELECT m.id FROM agent_message m JOIN agent_turn t USING(conversation_id, run_version)
            WHERE t.claim_id = ? AND m.role = 'user' AND m.kind = 'message') AND ${committed}`)
          .bind(conversationId, edit, claim, claim, conversationId),
      ]),
      // An ignored message write must not reserve the next version forever.
      this.db.prepare(`DELETE FROM agent_turn WHERE claim_id = ? AND run_version >
        (SELECT run_version FROM agent_conversation WHERE id = ?)`).bind(claim, conversationId),
    ]);
    const version = batch[2].results?.[0]?.runVersion;
    return typeof version === "number" ? version : null;
  }

  async saveToolBatch(userId: number, conversationId: number, runVersion: number, checkpoint: string): Promise<boolean> {
    const saved = await this.db.prepare(`UPDATE agent_turn SET batch_json = ?
      WHERE conversation_id = ? AND run_version = ? AND EXISTS (
        SELECT 1 FROM agent_conversation WHERE id = ? AND user_id = ? AND run_version = ?
          AND status = 'running' AND cancel_requested = 0 AND run_lease_owner IS ?)`)
      .bind(checkpoint, conversationId, runVersion, conversationId, userId, runVersion, this.owner).run();
    return saved.meta.changes === 1;
  }

  async loadToolBatch(userId: number, conversationId: number, runVersion: number): Promise<string | null> {
    const row = await this.db.prepare(`SELECT t.batch_json FROM agent_turn t JOIN agent_conversation c
      ON c.id = t.conversation_id AND c.run_version = t.run_version
      WHERE c.id = ? AND c.user_id = ? AND c.run_version = ? AND c.status = 'running' AND c.cancel_requested = 0`)
      .bind(conversationId, userId, runVersion).first<{ batch_json: string | null }>();
    return row?.batch_json ?? null;
  }

  async findClientTurn(conversationId: number, clientTurnId: string): Promise<number | null> {
    const row = await this.db.prepare(`SELECT run_version FROM agent_turn WHERE conversation_id = ? AND client_turn_id = ?`)
      .bind(conversationId, clientTurnId).first<{ run_version: number }>();
    return row?.run_version ?? null;
  }

  async activeBlogRuns(conversationId: number, runVersion: number): Promise<string[]> {
    const rows = await this.db.prepare(`SELECT invocation_id FROM agent_tool_invocation
      WHERE conversation_id = ? AND run_version = ? AND tool_name = 'blog_generate' AND status = 'RUNNING'`)
      .bind(conversationId, runVersion).all<{invocation_id: string}>();
    return rows.results.map(r => r.invocation_id);
  }

  async contextSnapshot(userId: number, conversationId: number) {
    return this.db.prepare(`SELECT COALESCE(${latestMessageIdSql}, 0) AS lastId,
      (SELECT context_json FROM agent_model_charge WHERE context_conversation_id=c.id
        ORDER BY created_at DESC, rowid DESC LIMIT 1) AS usage
      FROM agent_conversation c WHERE id=? AND user_id=?`).bind(conversationId, userId)
      .first<{ lastId: number; usage: string | null }>();
  }

  async compactIdle(userId: number, conversationId: number, version: number, lastId: number, summary: string) {
    const row = await this.db.prepare(`INSERT INTO agent_message (conversation_id, run_version, role, kind, content)
      SELECT c.id, c.run_version, 'assistant', 'compaction', ? FROM agent_conversation c
      WHERE c.id=? AND c.user_id=? AND c.run_version=? AND c.status NOT IN ('running','awaiting_approval')
        AND ${latestMessageIdSql}=? RETURNING id`)
      .bind(summary, conversationId, userId, version, lastId).first();
    return Boolean(row);
  }

  async ownedUserMessages(userId: number, conversationId: number, maxRunVersion: number, limit = 6) {
    const bound = Math.max(1, Math.min(10, Number.isSafeInteger(limit) ? limit : 6));
    const rows = await this.db.prepare(`
      SELECT COALESCE(m.run_version, 0) AS runVersion, m.content, m.created_at AS createdAt
      FROM agent_message m JOIN agent_conversation c ON c.id = m.conversation_id
      WHERE c.id = ? AND c.user_id = ? AND m.conversation_id = ?
        AND m.role = 'user' AND m.kind = 'message'
        AND (m.invocation_id IS NULL OR m.invocation_id GLOB 'steer:*')
        AND COALESCE(m.run_version, 0) <= ?
        AND length(trim(m.content)) > 0
      ORDER BY m.id DESC LIMIT ?
    `).bind(conversationId, userId, conversationId, maxRunVersion, bound)
      .all<{ runVersion: number; content: string; createdAt: string }>();
    return rows.results.reverse();
  }

  async recallHistory(userId: number, conversationId: number, version: number, query: string, limit: number) {
    const term = query.trim().slice(0, 100);
    if (!term) return [];
    const rows = await this.db.prepare(`SELECT m.id, m.role,
        substr(m.content, max(1, instr(lower(m.content), lower(?))-160), 520) AS excerpt
      FROM agent_message m JOIN agent_conversation c ON c.id=m.conversation_id
      WHERE c.user_id=? AND c.id=? AND coalesce(m.run_version,0) < ?
        AND m.kind IN ('message','answer') AND m.role IN ('user','assistant')
        AND instr(lower(m.content), lower(?))>0 ORDER BY m.id DESC LIMIT ?`)
      .bind(term, userId, conversationId, version, term, Math.max(1, Math.min(6, Number.isSafeInteger(limit) ? limit : 4)))
      .all<{ id: number; role: string; excerpt: string }>();
    return rows.results;
  }

  async activeArtifact(userId:number, conversationId:number): Promise<import("../interfaces/agent-run-repository.js").ArtifactReference | undefined> {
    const row = await this.db.prepare(`SELECT m.id AS messageId,
      json_extract(m.content,'$.framework') AS framework,
      json_extract(m.content,'$.kind') AS kind,
      json_extract(m.content,'$.files[0].path') AS filePath,
      json_extract(m.content,'$.files[0].attachmentId') AS attachmentId,
      json_extract(m.content,'$.version') AS version
      FROM agent_message m JOIN agent_conversation c ON c.id=m.conversation_id
      WHERE c.user_id=? AND c.id=? AND m.kind='artifact' AND json_valid(m.content)
      ORDER BY m.id DESC LIMIT 1`).bind(userId,conversationId)
      .first<{messageId:number;framework:string;kind:string;version:number;filePath:string;attachmentId:number}>();
    if (!row) return;
    const kind = row.framework === "AI Storybook" ? "storybook" : row.framework === "Sculta" || row.framework === "LyraForm 3D" ? "model_3d" : row.kind;
    if (kind !== "storybook" && kind !== "model_3d" && kind !== "gallery" && kind !== "document" && kind !== "presentation" && kind !== "code") return;
    const editors = {
      storybook:["edit_storybook"], model_3d:["generate_3d_model"], gallery:["update_gallery","list_conversation_media"],
      document:["generate_document","run_python"], presentation:["get_presentation","revise_presentation_slide"],
      code:["emit_artifact"],
    };
    const format = kind === "document" && typeof row.filePath === "string"
      ? row.filePath.match(/\.(docx|xlsx|tsv|csv|pdf|html)$/i)?.[1].toLowerCase() : undefined;
    return {messageId:row.messageId, kind, editableBy:editors[kind],
      ...(format && Number.isSafeInteger(row.attachmentId) && row.attachmentId>0
        ? {document:{format,attachmentId:row.attachmentId}} : {}),
      version:Number.isSafeInteger(row.version) && row.version > 0 ? row.version : row.messageId};
  }

  async recentToolNames(userId:number, conversationId:number, runVersion:number) {
    const rows = await this.db.prepare(`SELECT i.tool_name AS name
      FROM agent_tool_invocation i JOIN agent_conversation c ON c.id=i.conversation_id
      WHERE c.user_id=? AND c.id=? AND i.run_version BETWEEN ? AND ?
        AND i.status='SUCCEEDED' AND i.tool_name NOT IN ('load_tools','search_tools')
      GROUP BY i.tool_name ORDER BY MAX(i.id) DESC LIMIT 6`)
      .bind(userId,conversationId,runVersion-4,runVersion-1).all<{name:string}>();
    return rows.results.map(row=>row.name);
  }

  async latestStorybook(userId:number, conversationId:number) {
    const row=await this.db.prepare(`SELECT m.id AS base,json_extract(m.content,'$.story') AS content
      FROM agent_message m JOIN agent_conversation c ON c.id=m.conversation_id
      WHERE c.user_id=? AND c.id=? AND m.kind='artifact' AND json_valid(m.content)
        AND json_extract(m.content,'$.framework')='AI Storybook'
        AND json_extract(m.content,'$.files[0].language')='mp4'
      ORDER BY m.id DESC LIMIT 1`).bind(userId,conversationId).first<{base:number;content:string}>();
    return row ?? undefined;
  }

  async latestModel(userId:number, conversationId:number) {
    const row = await this.db.prepare(`
      SELECT m.content FROM agent_message m JOIN agent_conversation c ON c.id=m.conversation_id
      WHERE c.user_id=? AND m.conversation_id=? AND m.kind='artifact'
      ORDER BY m.id DESC LIMIT 1`).bind(userId,conversationId).first<{content:string}>();
    if (!row) return;
    try {
      const value = JSON.parse(row.content);
      const file = value.files?.[0];
      if (((value.framework === "Sculta" && file?.language === "sculta") || (value.framework === "LyraForm 3D" && file?.language === "lyraform")) && typeof file.content === "string" && file.content.length <= 8000)
        return file.content as string;
    } catch { return; }
  }

  async recentMessages(conversationId: number, limit = 40): Promise<AgentRunMessage[]> {
    const maxRows = Math.max(4, Math.min(240, Number.isSafeInteger(limit) ? limit : 40));
    const tailRows = maxRows - 1;
    const latestCompaction = await this.db.prepare(`
      SELECT id, role, kind, content, attachments_json AS attachmentsJson
      FROM agent_message
      WHERE conversation_id = ? AND kind = 'compaction'
      ORDER BY id DESC LIMIT 1
    `).bind(conversationId).first<AgentRunMessage>();

    if (!latestCompaction) {
      const result = await this.db.prepare(`
        -- Legacy conversations can exceed the tail limit without any summary. Keep their initial goal, too.
        WITH first_message AS (SELECT id FROM agent_message
          WHERE conversation_id=? AND kind IN ('message','answer') AND role='user'
          AND kind='message' ORDER BY id LIMIT 1),
        recent AS (SELECT id FROM agent_message WHERE conversation_id=? AND role IN ('user','assistant')
          AND kind IN ('message','answer') ORDER BY id DESC LIMIT ?)
        SELECT id, role, kind, content, attachments_json AS attachmentsJson, created_at AS createdAt, run_version AS runVersion, invocation_id AS invocationId FROM agent_message
          WHERE +conversation_id=? AND id IN (SELECT id FROM first_message UNION ALL SELECT id FROM recent)
          ORDER BY id
      `).bind(conversationId, conversationId, maxRows, conversationId).all<AgentRunMessage>();
      const history = result.results;
      return history.length > maxRows ? [history[0]!, ...history.slice(-tailRows)] : history;
    }

    const { coversUntilId, summary } = parseCompactionContent(latestCompaction.content, latestCompaction.id);
    const tail = await this.db.prepare(`
      SELECT id, role, kind, content, attachmentsJson, createdAt, runVersion, invocationId FROM (
        SELECT id, role, kind, content, attachments_json AS attachmentsJson, created_at AS createdAt, run_version AS runVersion, invocation_id AS invocationId FROM agent_message
        WHERE conversation_id = ? AND role IN ('user', 'assistant')
          AND kind IN ('message', 'answer')
          AND id > ?
        ORDER BY id DESC LIMIT ?
      ) ORDER BY id ASC
    `).bind(conversationId, coversUntilId, tailRows).all<AgentRunMessage>();

    return [
      {
        ...latestCompaction,
        id: coversUntilId,
        content: formatCompactionDisplay(summary),
      },
      ...tail.results,
    ];
  }

  /** An interrupted read can never authorize a new write. Only resume a confirmed draft from that same turn. */
  async interruptedPresentationRead(userId:number,conversationId:number,runVersion:number) {
    const row = await this.db.prepare(`WITH last AS (
      SELECT i.id, i.tool_name, i.status, i.arguments_json, i.conversation_id, i.run_version
      FROM agent_tool_invocation i JOIN agent_conversation c ON c.id=i.conversation_id
      WHERE c.user_id=? AND c.id=? AND c.run_version=? AND i.run_version=c.run_version-1
      ORDER BY i.id DESC LIMIT 1
    )
    SELECT json_extract(w.result_json,'$.id') id, json_extract(w.result_json,'$.version') version
    FROM last l JOIN agent_tool_invocation w ON w.conversation_id=l.conversation_id AND w.run_version=l.run_version
    WHERE l.tool_name IN ('get_presentation','report_presentation_progress') AND l.status IN ('FAILED','UNKNOWN')
      AND w.tool_name IN ('create_presentation','revise_presentation_slide') AND w.status='SUCCEEDED'
      AND json_valid(w.result_json) AND json_extract(w.result_json,'$.conversationId')=l.conversation_id
      AND NOT EXISTS (SELECT 1 FROM agent_tool_invocation x WHERE x.conversation_id=l.conversation_id
        AND x.run_version=l.run_version AND x.id>w.id AND (
          (x.id<l.id AND x.status!='SUCCEEDED') OR
          x.tool_name NOT IN ('get_presentation','report_presentation_progress','plan_tasks') OR
          (x.tool_name='get_presentation' AND CASE WHEN json_valid(x.arguments_json) THEN
            json_extract(x.arguments_json,'$.id') IS NOT json_extract(w.result_json,'$.id') OR
            COALESCE(json_extract(x.arguments_json,'$.version'),json_extract(w.result_json,'$.version')) IS NOT json_extract(w.result_json,'$.version')
            ELSE 1 END)))
    ORDER BY w.id DESC LIMIT 1`).bind(userId,conversationId,runVersion).first<{id:string;version:number}>();
    if (row && /^[a-f0-9]{32}$/.test(row.id) && Number.isSafeInteger(row.version) && row.version > 0) return {id:row.id,version:row.version};
  }

  async previousImageReceipts(userId:number,conversationId:number,runVersion:number){
    const rows=await this.db.prepare(`SELECT i.tool_name tool, substr(json_extract(i.arguments_json,'$.prompt'),1,100) prompt,
      json_extract(i.result_json,'$.assetId') assetId FROM agent_tool_invocation i JOIN agent_conversation c ON c.id=i.conversation_id
      WHERE c.user_id=? AND c.id=? AND i.run_version=? AND i.status='SUCCEEDED' AND i.tool_name IN ('image_edit','image_generate')
      AND json_valid(i.arguments_json) AND json_valid(i.result_json) AND json_extract(i.result_json,'$.ok')=1
      AND json_extract(i.result_json,'$.url') IS NOT NULL ORDER BY i.id LIMIT 40`).bind(userId,conversationId,runVersion-1).all<{tool:string;prompt:string;assetId:number}>();
    return rows.results;
  }

  async previousDelivery(userId:number,conversationId:number,runVersion:number) {
    const row=await this.db.prepare(`SELECT e.data_content AS data FROM agent_event e JOIN agent_conversation c ON c.id=e.conversation_id
      WHERE c.user_id=? AND c.id=? AND e.run_version=? AND e.event_type='delivery_checkpoint'
      AND EXISTS (SELECT 1 FROM agent_message m WHERE m.conversation_id=c.id AND m.run_version=e.run_version AND m.kind='answer')
      ORDER BY e.id DESC LIMIT 1`).bind(userId,conversationId,runVersion-1).first<{data:string}>();
    if(!row)return;
    const saved=JSON.parse(row.data);
    return saved.pending ? saved.delivery : undefined;
  }

  async recentToolResults(conversationId: number): Promise<unknown[]> {
    return (await this.recentToolSnapshot(conversationId)).results;
  }

  async recentToolSnapshot(conversationId: number) {
    const rows = await this.db.prepare(`SELECT run_version AS runVersion, event_type AS eventType, data_content AS dataContent FROM agent_event
      WHERE conversation_id = ? AND event_type IN (${toolEventsSql})
        AND json_valid(data_content) ORDER BY id DESC LIMIT 40`)
      .bind(conversationId).all<{runVersion: number; eventType: string; dataContent: string}>();
    const visible = visibleToolEvents(rows.results);
    const entries = boundedToolEntries(visible.map(row => projectToolEvent(row.eventType, JSON.parse(row.dataContent))));
    return { results: entries.map(entry => entry.result), resultRuns: entries.map(entry => visible[entry.index]!.runVersion),
      latestRun: rows.results[0]?.runVersion };
  }

  async appendEvent(
    conversationId: number,
    runVersion: number,
    eventType: string,
    data: unknown,
  ): Promise<number> {
    const row = await this.db.prepare(`
      INSERT INTO agent_event (conversation_id, run_version, event_type, data_content)
      SELECT ?, ?, ?, ? WHERE EXISTS (
        SELECT 1 FROM agent_conversation WHERE id = ? AND run_version = ?
          AND status = 'running' AND cancel_requested = 0 AND (? = 1 OR run_lease_owner IS ?)
      ) RETURNING id
    `).bind(conversationId, runVersion, eventType, JSON.stringify(data), conversationId, runVersion, this.imageTask ? 1 : 0, this.owner).first<{ id: number }>();
    if (!row) throw new DOMException("The operation was aborted", "AbortError");
    return row.id;
  }

  // The replay cursor and history must see the same progress, even if this
  // consumer loses its lease before it can forward the event.
  async appendCommentary(userId: number, conversationId: number, runVersion: number, data: unknown) {
    const content = JSON.stringify(data);
    const args = [content, conversationId, runVersion, userId, this.owner];
    const active = `FROM agent_conversation WHERE id = ? AND run_version = ? AND user_id = ?
      AND run_lease_owner IS ? AND status = 'running' AND cancel_requested = 0`;
    const [event] = await this.db.batch([
      this.db.prepare(`INSERT INTO agent_event (conversation_id, run_version, event_type, data_content)
        SELECT id, run_version, 'commentary', ? ${active} RETURNING id`).bind(...args),
      this.db.prepare(`INSERT INTO agent_message (conversation_id, run_version, role, kind, content)
        SELECT id, run_version, 'assistant', 'commentary', ? ${active}`).bind(...args),
    ]);
    const id = (event.results?.[0] as { id: number } | undefined)?.id;
    if (!id) throw new DOMException("The operation was aborted", "AbortError");
    return id;
  }

  async recentCommentary(userId: number, conversationId: number, runVersion: number) {
    const rows = await this.db.prepare(`SELECT m.content, m.created_at AS createdAt
      FROM agent_message m JOIN agent_conversation c ON c.id = m.conversation_id AND c.run_version = m.run_version
      WHERE m.conversation_id = ? AND m.run_version = ? AND c.user_id = ? AND c.run_lease_owner IS ?
        AND m.kind = 'commentary' AND c.status = 'running' AND c.cancel_requested = 0
      ORDER BY m.id DESC LIMIT 14`).bind(conversationId, runVersion, userId, this.owner)
      .all<{content: string; createdAt: string}>();
    return rows.results.reverse();
  }

  // A committed intent makes any later upload ambiguous. Never reclaim it, even after lease expiry.
  async claimSandboxUpload(userId:number,conversationId:number,runVersion:number,invocationId:string) {
    const row = await this.db.prepare(`UPDATE agent_tool_invocation SET result_json='{"uploadStarted":true}'
      WHERE invocation_id=? AND conversation_id=? AND run_version=? AND status='RUNNING'
        AND tool_name='run_python' AND result_json IS NULL AND EXISTS (
          SELECT 1 FROM agent_conversation WHERE id=? AND user_id=? AND run_version=?
            AND status='running' AND cancel_requested=0 AND run_lease_owner IS ?)`)
      .bind(invocationId,conversationId,runVersion,conversationId,userId,runVersion,this.owner).run();
    return row.meta.changes === 1;
  }

  async startToolInvocation(input: AgentToolInvocationStartInput): Promise<boolean> {
    // A replacement lease may reuse only the identical pending read or UI notification.
    if (input.resumePresentation) {
      if (!this.owner || this.imageTask) return false;
      const row = await this.db.prepare(`SELECT 1 FROM agent_tool_invocation i
        JOIN agent_conversation c ON c.id=i.conversation_id AND c.run_version=i.run_version
        WHERE i.conversation_id=? AND i.run_version=? AND i.invocation_id=? AND i.tool_name=?
          AND i.tool_name IN ('get_presentation','report_presentation_progress') AND i.arguments_json=?
          AND i.status='RUNNING' AND i.parent_invocation_id IS NULL AND i.result_json IS NULL
          AND c.status='running' AND c.cancel_requested=0 AND c.run_lease_owner=? AND ${currentInstructions("c")}`)
        .bind(input.conversationId,input.runVersion,input.invocationId,input.toolName,input.argumentsJson,this.owner).first();
      return !!row;
    }
    const outcome = await this.db.prepare(`
      INSERT INTO agent_tool_invocation (
        conversation_id, run_version, invocation_id, tool_name, arguments_json, status, parent_invocation_id, started_at
      )
      SELECT ?, ?, ?, ?, ?, 'RUNNING', ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      WHERE EXISTS (
        SELECT 1 FROM agent_conversation
        WHERE id = ? AND run_version = ? AND status = 'running' AND cancel_requested = 0 AND (? = 1 OR run_lease_owner IS ?)
          AND ${currentInstructions()}
      )
      ON CONFLICT(invocation_id) DO NOTHING
    `).bind(
      input.conversationId,
      input.runVersion,
      input.invocationId,
      input.toolName.slice(0, 128),
      input.argumentsJson.slice(0, 100_000),
      input.parentInvocationId ?? null,
      input.startedAt ?? null,
      input.conversationId,
      input.runVersion,
      this.imageTask ? 1 : 0, this.owner,
    ).run();
    return outcome.meta.changes === 1;
  }

  async finishToolInvocation(input: AgentToolInvocationFinishInput): Promise<void> {
    const resultJson = journalResult(input.resultJson);
    const errorMessage = typeof input.errorMessage === "string" ? input.errorMessage.slice(0, 4_000) : null;
    // Only an existing, owned invocation may settle. The durable image executor and the
    // parent can observe the same completion; neither may overwrite a terminal receipt.
    const outcome = await this.db.prepare(`
      UPDATE agent_tool_invocation
      SET status = ?, result_json = COALESCE(?, result_json), error_message = ?,
          completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE invocation_id = ? AND conversation_id = ? AND run_version = ? AND status = 'RUNNING'
        AND (? = 1 OR EXISTS (SELECT 1 FROM agent_conversation c WHERE c.id = agent_tool_invocation.conversation_id
          AND c.run_version = agent_tool_invocation.run_version AND c.run_lease_owner IS ?))
    `).bind(
      input.status,
      resultJson,
      errorMessage,
      input.invocationId,
      input.conversationId,
      input.runVersion,
      this.imageTask ? 1 : 0, this.owner,
    ).run();
    if (outcome.meta.changes === 1) return;
    const existing = await this.db.prepare(`SELECT status FROM agent_tool_invocation
      WHERE invocation_id = ? AND conversation_id = ? AND run_version = ?`)
      .bind(input.invocationId, input.conversationId, input.runVersion).first<{ status: string }>();
    if (existing?.status !== input.status) throw new Error("Tool execution receipt was not persisted or conflicts with a prior result");
  }

  async saveSpecialMessage(
    userId: number,
    conversationId: number,
    runVersion: number,
    kind: AgentSpecialMessageKind,
    content: unknown,
  ): Promise<void> {
    const serialized = typeof content === "string" && (kind === "thought" || kind === "reflection" || kind === "compaction")
      ? content
      : JSON.stringify(content);
    const row = await this.db.prepare(`
      INSERT INTO agent_message (conversation_id, run_version, role, kind, content)
      SELECT ?, ?, 'assistant', ?, ?
      WHERE EXISTS (
        SELECT 1 FROM agent_conversation
        WHERE id = ? AND user_id = ? AND run_version = ? AND status = 'running' AND cancel_requested = 0 AND (? = 1 OR run_lease_owner IS ?)
      )
      RETURNING id
    `).bind(conversationId, runVersion, kind, serialized, conversationId, userId, runVersion, this.imageTask ? 1 : 0, this.owner)
      .first<{ id: number }>();
    if (!row) throw new Error("本轮对话已结束或被替代");
  }

  async finishTurn(
    userId: number,
    conversationId: number,
    runVersion: number,
    answer: string,
    steeringVersion?: number,
    meta?: Record<string, unknown>,
  ): Promise<{ completeEventId: number }> {
    // The answer, terminal event and ready state become visible atomically, so a
    // reconnect never observes a finished conversation with an incomplete snapshot.
    // The same fence covers the answer, terminal event and status in one D1 transaction.
    const fence = steeringVersion === undefined ? "" : `AND NOT EXISTS (
      SELECT 1 FROM agent_message m WHERE m.conversation_id=agent_conversation.id
      AND m.run_version=agent_conversation.run_version AND m.kind='message'
      AND m.invocation_id GLOB 'steer:*' AND m.id > ?)`;
    const expected = steeringVersion === undefined ? [] : [steeringVersion];
    const completePayload = JSON.stringify(meta ? { ...meta, status: "ready" } : { status: "ready" });
    const results = await this.db.batch([
      this.db.prepare(`
        INSERT INTO agent_message (conversation_id, run_version, role, kind, content)
        SELECT ?, ?, 'assistant', 'answer', ?
        WHERE EXISTS (SELECT 1 FROM agent_conversation
          WHERE id = ? AND user_id = ? AND run_version = ? AND status = 'running' AND cancel_requested = 0 AND (? = 1 OR run_lease_owner IS ?) ${fence})
      `).bind(conversationId, runVersion, answer, conversationId, userId, runVersion, this.imageTask ? 1 : 0, this.owner, ...expected),
      this.db.prepare(`
        INSERT INTO agent_event (conversation_id, run_version, event_type, data_content)
        SELECT ?, ?, 'complete', ?
        WHERE EXISTS (SELECT 1 FROM agent_conversation
          WHERE id = ? AND user_id = ? AND run_version = ? AND status = 'running' AND cancel_requested = 0 AND (? = 1 OR run_lease_owner IS ?) ${fence})
        RETURNING id
      `).bind(conversationId, runVersion, completePayload, conversationId, userId, runVersion, this.imageTask ? 1 : 0, this.owner, ...expected),
      this.db.prepare(`
      UPDATE agent_conversation
      SET status = 'ready', error_message = NULL, cancel_requested = 0,
          last_completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = ? AND user_id = ? AND run_version = ? AND status = 'running' AND cancel_requested = 0 AND (? = 1 OR run_lease_owner IS ?) ${fence}
      RETURNING id
    `).bind(conversationId, userId, runVersion, this.imageTask ? 1 : 0, this.owner, ...expected),
    ]);
    // agent_turn_retire can add a second change to the D1 count. Check the updated row itself.
    if (results[2].results?.[0]?.id !== conversationId) throw new Error("本轮对话已结束或被替代");
    const completeEventId = results[1].results?.[0]?.id;
    if (typeof completeEventId !== "number") throw new Error("智能体事件保存失败");
    return { completeEventId };
  }

  async failTurn(userId: number, conversationId: number, runVersion: number, message: string): Promise<number> {
    const results = await this.db.batch([
      this.db.prepare(`
        INSERT INTO agent_event (conversation_id, run_version, event_type, data_content)
        SELECT id, run_version, 'error', ? FROM agent_conversation
        WHERE id = ? AND user_id = ? AND run_version = ? AND status = 'running' AND cancel_requested = 0 AND (? = 1 OR run_lease_owner IS ?)
        RETURNING id
      `).bind(JSON.stringify(message), conversationId, userId, runVersion, this.imageTask ? 1 : 0, this.owner),
      this.db.prepare(`
      UPDATE agent_conversation
      SET status = 'failed', error_message = ?, cancel_requested = 0,
          last_completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = ? AND user_id = ? AND run_version = ? AND status = 'running' AND cancel_requested = 0 AND (? = 1 OR run_lease_owner IS ?)
    `).bind(message, conversationId, userId, runVersion, this.imageTask ? 1 : 0, this.owner),
    ]);
    const id = results[0].results?.[0]?.id;
    // A late worker must not report an error for an already completed or superseded run.
    return typeof id === "number" ? id : 0;
  }

  async requestCancellation(userId: number, conversationId: number, runVersion: number): Promise<boolean> {
    const result = await this.db.prepare(`UPDATE agent_conversation SET cancel_requested = 1
      WHERE id = ? AND user_id = ? AND run_version = ? AND status = 'running'`)
      .bind(conversationId, userId, runVersion).run();
    return result.meta.changes === 1;
  }

  /** A delivery id is the fencing token. Renewal uses the same token, never just the run number. */
  async claimRunLease(userId: number, conversationId: number, runVersion: number, owner: string = crypto.randomUUID()): Promise<boolean> {
    const result = await this.db.prepare(`
      UPDATE agent_conversation SET run_lease_owner = ?, run_lease_generation = run_lease_generation + 1,
        run_lease_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = ? AND user_id = ? AND run_version = ? AND status = 'running' AND cancel_requested = 0
        AND (run_lease_at IS NULL OR run_lease_at < ?)
        AND NOT EXISTS (SELECT 1 FROM agent_approval a JOIN agent_tool_invocation i ON i.invocation_id = a.invocation_id
          WHERE a.conversation_id = agent_conversation.id AND a.run_version = agent_conversation.run_version
            AND i.status IN ('WAITING_APPROVAL','RUNNING'))
    `).bind(owner, conversationId, userId, runVersion, leaseCutoff()).run();
    return result.meta.changes === 1;
  }

  async releaseRunLease(userId: number, conversationId: number, runVersion: number, owner?: string): Promise<void> {
    await this.db.prepare(`UPDATE agent_conversation SET run_lease_at = NULL, run_lease_owner = NULL
      WHERE id = ? AND user_id = ? AND run_version = ? AND status = 'running' AND cancel_requested = 0
        AND run_lease_owner IS ?`)
      .bind(conversationId, userId, runVersion, owner ?? this.owner).run();
  }

  async touchTurnLease(userId: number, conversationId: number, runVersion: number): Promise<void> {
    await this.db.prepare(`UPDATE agent_conversation SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
        run_lease_at = CASE WHEN run_lease_at IS NOT NULL THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE run_lease_at END
      WHERE id = ? AND user_id = ? AND run_version = ? AND status = 'running' AND cancel_requested = 0
        AND run_lease_owner IS ?`).bind(conversationId, userId, runVersion, this.owner).run();
  }

  async recordModelCharge(charge: AgentTurnCharge, snapshot?: { conversationId: number; json: string }): Promise<boolean> {
    const result = snapshot ? await this.db.prepare(`INSERT INTO agent_model_charge
      (model_call_id, charge_json, context_conversation_id, context_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(model_call_id) DO NOTHING`).bind(charge.bizKey, JSON.stringify(charge), snapshot.conversationId, snapshot.json).run()
      : await this.db.prepare(`INSERT INTO agent_model_charge(model_call_id, charge_json) VALUES (?, ?)
      ON CONFLICT(model_call_id) DO NOTHING`).bind(charge.bizKey, JSON.stringify(charge)).run();
    return result.meta.changes === 1;
  }

  async ackModelCharge(modelCallId: string): Promise<void> {
    await this.db.prepare(`UPDATE agent_model_charge SET delivered_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE model_call_id = ? AND delivered_at IS NULL`).bind(modelCallId).run();
  }

  async pendingModelCharges(): Promise<AgentTurnCharge[]> {
    // Short visibility timeout prevents a permanently unavailable bill from starving the next page.
    const rows = await this.db.prepare(`UPDATE agent_model_charge
      SET retry_after = strftime('%Y-%m-%dT%H:%M:%fZ','now','+5 minutes')
      WHERE model_call_id IN (SELECT model_call_id FROM agent_model_charge WHERE delivered_at IS NULL
        AND retry_after <= strftime('%Y-%m-%dT%H:%M:%fZ','now') ORDER BY retry_after LIMIT 20)
      RETURNING charge_json`).all<{charge_json: string}>();
    recordD1Usage('agent.charges', rows);
    return rows.results.map(row => JSON.parse(row.charge_json) as AgentTurnCharge);
  }

  async pendingApprovalDispatches(): Promise<AgentApprovalMessage[]> {
    // Drive the minute sweep from the partial outbox, not every historical approval.
    // Only re-enqueue decided work that never acquired an execution lease. A started
    // publication or remote invocation is never made retryable by the passage of time.
    const rows = await this.db.prepare(`SELECT a.user_id AS userId, a.conversation_id AS conversationId, a.id AS approvalId
      FROM agent_turn t INDEXED BY idx_agent_turn_pending
      CROSS JOIN agent_conversation c ON c.id = t.conversation_id AND c.run_version = t.run_version
      CROSS JOIN agent_tool_invocation i INDEXED BY idx_agent_tool_invocation_conversation_run
        ON i.conversation_id = t.conversation_id AND i.run_version = t.run_version
      CROSS JOIN agent_approval a ON a.invocation_id = i.invocation_id
        AND a.conversation_id = t.conversation_id AND a.run_version = t.run_version AND a.user_id = c.user_id
      WHERE a.status = 'APPROVED' AND a.decided_at < ? AND i.status = 'RUNNING' AND i.execution_lease_at IS NULL
        AND c.status = 'running' AND c.cancel_requested = 0 AND t.dispatch_json IS NOT NULL
        AND a.tool_name <> 'get_user_location' AND json_valid(a.summary_json)
        AND COALESCE(json_extract(a.summary_json, '$.deliveryTrack'), '') <> 'local_connector'
      ORDER BY a.decided_at LIMIT 10`).bind(new Date(Date.now() - 30_000).toISOString())
      .all<Omit<AgentApprovalMessage, "kind">>();
    recordD1Usage('agent.approvals', rows);
    return rows.results.map(row => ({ ...row, kind: "approval" }));
  }

  async pendingDispatches(): Promise<AgentTurnMessage[]> {
    const rows = await this.db.prepare(`SELECT t.conversation_id, t.run_version, c.user_id, t.dispatch_json
      FROM agent_turn t JOIN agent_conversation c ON c.id = t.conversation_id AND c.run_version = t.run_version
      WHERE t.dispatch_json IS NOT NULL AND c.status = 'running' AND c.cancel_requested = 0
        AND t.created_at < ? AND (t.dispatched_at IS NULL OR t.dispatched_at < ?)
        AND (c.run_lease_at IS NULL OR c.run_lease_at < ?)
        AND NOT EXISTS (SELECT 1 FROM agent_tool_invocation i INDEXED BY idx_agent_tool_invocation_conversation_run
          CROSS JOIN agent_approval a ON a.invocation_id = i.invocation_id
          WHERE i.conversation_id = t.conversation_id AND i.run_version = t.run_version
            AND a.conversation_id = t.conversation_id AND a.run_version = t.run_version AND i.status IN ('WAITING_APPROVAL','RUNNING'))
      ORDER BY COALESCE(t.dispatched_at, t.created_at) LIMIT 20`)
      .bind(new Date(Date.now() - 30_000).toISOString(), leaseCutoff(), leaseCutoff())
      .all<{conversation_id: number; user_id: number; run_version: number; dispatch_json: string}>();
    recordD1Usage('agent.dispatch', rows);
    return rows.results.map(row => ({ ...JSON.parse(row.dispatch_json), userId: row.user_id,
      conversationId: row.conversation_id, runVersion: row.run_version }));
  }

  async markDispatched(conversationId: number, runVersion: number): Promise<void> {
    await this.db.prepare(`UPDATE agent_turn SET dispatched_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE conversation_id = ? AND run_version = ? AND dispatch_json IS NOT NULL`)
      .bind(conversationId, runVersion).run();
  }

  async recoveryState(conversationId: number, runVersion: number) {
    const row = await this.db.prepare(`SELECT t.batch_json, t.created_at AS turnCreatedAt, t.dispatched_at AS dispatchedAt,
        c.run_lease_generation,
        EXISTS(SELECT 1 FROM agent_event e WHERE e.conversation_id = c.id AND e.run_version = c.run_version
          AND e.event_type = 'started') AS started
      FROM agent_conversation c LEFT JOIN agent_turn t ON t.conversation_id = c.id AND t.run_version = c.run_version
      WHERE c.id = ? AND c.run_version = ? AND c.run_lease_owner = ? AND c.cancel_requested = 0 AND c.status = 'running'`)
      .bind(conversationId, runVersion, this.owner)
      .first<{batch_json: string | null; turnCreatedAt: string | null; dispatchedAt: string | null; run_lease_generation: number; started: number}>();
    if (!row) throw new DOMException("Lease lost", "AbortError");
    if (row.run_lease_generation === 1 && !row.batch_json && !row.started) {
      return {
        batch: null,
        started: false,
        generation: 1,
        receipts: [],
        turnCreatedAt: row.turnCreatedAt,
        dispatchedAt: row.dispatchedAt,
      };
    }
    const receipts = await this.db.prepare(`SELECT i.invocation_id AS invocationId, last.invocation_id AS attemptId, i.tool_name AS tool,
        CASE WHEN i.tool_name='report_presentation_progress' AND i.status='RUNNING' THEN EXISTS (
          SELECT 1 FROM agent_event e WHERE e.conversation_id=i.conversation_id AND e.run_version=i.run_version
          AND e.event_type='presentation_progress' AND json_valid(e.data_content)
          AND json_extract(e.data_content,'$.invocationId')=i.invocation_id) END AS progressShown,
        COALESCE(last.status, i.status) AS status, COALESCE(last.result_json, i.result_json) AS resultJson
      FROM agent_tool_invocation i LEFT JOIN agent_tool_invocation last ON last.id = (
        SELECT MAX(id) FROM agent_tool_invocation WHERE parent_invocation_id = i.invocation_id)
      WHERE i.conversation_id = ? AND i.run_version = ? AND i.parent_invocation_id IS NULL ORDER BY i.id`)
      .bind(conversationId, runVersion).all<AgentActionReceipt>();
    return {
      batch: row.batch_json,
      started: Boolean(row.started),
      generation: row.run_lease_generation,
      receipts: receipts.results,
      turnCreatedAt: row.turnCreatedAt,
      dispatchedAt: row.dispatchedAt,
    };
  }

  async cancelTurn(userId: number, conversationId: number, expectedRunVersion?: number): Promise<AgentConversationRecord | null> {
    const current = await this.db.prepare(`SELECT ${CONVERSATION_COLUMNS} FROM agent_conversation
      WHERE id = ? AND user_id = ?`).bind(conversationId, userId).first<AgentConversationRecord>();
    if (!current || (current.status !== "running" && current.status !== "awaiting_approval")) return current;
    if (expectedRunVersion !== undefined && current.runVersion !== expectedRunVersion) return current;
    // Revoke this version atomically with its terminal event (and pending approval if waiting).
    // A delayed stop must never cancel a newly claimed turn.
    const statements = [];
    try {
      const tables = await this.db.prepare(`
        SELECT COUNT(*) AS count FROM sqlite_master
        WHERE type = 'table' AND name IN ('agent_approval', 'agent_tool_invocation')
      `).first<{ count: number }>();
      if ((tables?.count ?? 0) === 2) {
        if (current.status === "awaiting_approval") {
          statements.push(
            this.db.prepare(`UPDATE agent_approval
              SET status = 'REJECTED', decision_reason = '用户取消待审批操作',
                  decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
              WHERE conversation_id = ? AND user_id = ? AND run_version = ? AND status = 'PENDING'`)
              .bind(conversationId, userId, current.runVersion),
            this.db.prepare(`UPDATE agent_tool_invocation
              SET status = 'FAILED', error_message = '用户取消待审批操作',
                  completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
              WHERE conversation_id = ? AND run_version = ? AND status = 'WAITING_APPROVAL'`)
              .bind(conversationId, current.runVersion),
          );
        }
        statements.push(
          this.db.prepare(`${interruptedToolUpdate("CANCELLED")}
            AND EXISTS (SELECT 1 FROM agent_conversation c WHERE c.id = agent_tool_invocation.conversation_id
              AND c.run_version = agent_tool_invocation.run_version AND c.status IN ('running', 'awaiting_approval'))`)
            .bind("用户停止了当前任务", conversationId, current.runVersion),
        );
      }
    } catch {
      // Lightweight test databases without approval tables still transition conversation state cleanly.
    }
    statements.push(
      // Commit only durable answer chunks in the same transaction as revocation.
      // Never promote reasoning, tool events or a client-supplied preview to history.
      this.db.prepare(`INSERT INTO agent_message (conversation_id, run_version, role, kind, content)
        SELECT c.id, c.run_version, 'assistant', 'answer', chunks.body
        FROM agent_conversation c CROSS JOIN (
          SELECT group_concat(part, '') AS body FROM (
            SELECT json_extract(data_content, '$') AS part FROM agent_event
            WHERE conversation_id = ? AND run_version = ? AND event_type = 'answer_delta'
              AND id > COALESCE((SELECT MAX(reset.id) FROM agent_event reset
                WHERE reset.conversation_id=agent_event.conversation_id AND reset.run_version=agent_event.run_version
                  AND reset.event_type='steering_applied'),0)
              AND CASE WHEN json_valid(data_content) THEN json_type(data_content) = 'text' ELSE 0 END
            ORDER BY id
          )
        ) chunks
        WHERE c.id = ? AND c.user_id = ? AND c.run_version = ? AND c.status = 'running'
          AND ${currentInstructions("c")}
          AND trim(chunks.body, char(9,10,13,32)) <> ''
          AND NOT EXISTS (SELECT 1 FROM agent_message m WHERE m.conversation_id = c.id
            AND m.run_version = c.run_version AND m.role = 'assistant' AND m.kind = 'answer')`)
        .bind(conversationId, current.runVersion, conversationId, userId, current.runVersion),
      this.db.prepare(`INSERT INTO agent_event (conversation_id, run_version, event_type, data_content)
        SELECT id, run_version, 'complete', ? FROM agent_conversation
        WHERE id = ? AND user_id = ? AND run_version = ? AND status IN ('running', 'awaiting_approval')`)
        .bind(JSON.stringify({ status: "ready", cancelled: true }), conversationId, userId, current.runVersion),
      this.db.prepare(`UPDATE agent_conversation SET status = 'ready', cancel_requested = 1,
        error_message = NULL, last_completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE id = ? AND user_id = ? AND run_version = ? AND status IN ('running', 'awaiting_approval')`)
        .bind(conversationId, userId, current.runVersion),
    );
    await this.db.batch(statements);
    return this.findOwnedConversation(userId, conversationId);
  }

  async isCancellationRequested(userId: number, conversationId: number, runVersion: number, observeSteering?: (revision: number) => void): Promise<boolean> {
    const row = await this.db.prepare(`
      SELECT cancel_requested AS cancelRequested
      ${observeSteering ? `, (SELECT MAX(m.id) FROM agent_message m WHERE m.conversation_id=agent_conversation.id
        AND m.run_version=agent_conversation.run_version AND m.kind='message' AND m.invocation_id GLOB 'steer:*') AS revision` : ""}
      FROM agent_conversation
      WHERE id = ? AND user_id = ? AND run_version = ? AND status = 'running' AND (? = 1 OR run_lease_owner IS ?)
    `).bind(conversationId, userId, runVersion, this.imageTask ? 1 : 0, this.owner).first<{ cancelRequested: number; revision?: number }>();
    if (row && !row.cancelRequested) observeSteering?.(row.revision ?? 0);
    // Completed, deleted and superseded versions have no execution authority.
    return !row || row.cancelRequested === 1;
  }

  async ownedEventPage(userId: number, conversationId: number, runVersion: number, cursor: number) {
    // Keep the owner row even for an empty page. One indexed read returns both the
    // event cursor and a consistent state, without loading titles, plans or messages.
    const page = await this.db.prepare(`
      SELECT e.id, e.event_type AS eventType, e.data_content AS dataContent, e.created_at AS createdAt,
             c.status, c.run_version AS activeVersion, c.updated_at AS updatedAt
      FROM agent_conversation c LEFT JOIN agent_event e
        ON e.conversation_id=c.id AND e.run_version=? AND e.id>?
      WHERE c.id=? AND c.user_id=? ORDER BY e.id ASC LIMIT 100
    `).bind(runVersion, cursor, conversationId, userId)
      .all<{id:number|null;eventType:string;dataContent:string;createdAt:string;status:string;activeVersion:number;updatedAt:string}>();
    recordD1Usage('agent.replay', page);
    const state = page.results[0];
    if (!state) return { events: [], running: false };
    let running = state.activeVersion === runVersion && state.status === 'running';
    if (running && Date.parse(state.updatedAt) < Date.now() - 180_000) {
      // Preserve the stale-turn recovery and its conditional writes, including the final error event.
      const current = await this.findOwnedConversation(userId, conversationId);
      running = current?.runVersion === runVersion && current.status === 'running';
    }
    const events: AgentRunEvent[] = [];
    for (const {id, eventType, dataContent, createdAt} of page.results) {
      if (id !== null) events.push({id, eventType, dataContent, createdAt});
    }
    return { events, running };
  }

  async listEventsAfter(conversationId: number, runVersion: number, afterEventId: number): Promise<AgentRunEvent[]> {
    const result = await this.db.prepare(`
      SELECT id, event_type AS eventType, data_content AS dataContent,
             created_at AS createdAt
      FROM agent_event WHERE conversation_id = ? AND run_version = ? AND id > ?
      ORDER BY id ASC LIMIT 100
    `).bind(conversationId, runVersion, afterEventId).all<AgentRunEvent>();
    recordD1Usage('agent.replay', result);
    return result.results;
  }
}
