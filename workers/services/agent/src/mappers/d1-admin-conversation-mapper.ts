import { toolEventsSql } from "./tool-event-sql.js";
import type { D1Binding } from "@dinqor/worker-runtime";
import type { AdminConversationRepository, AdminConversationListQuery, AdminConversationListPage, DiagnosticQuery } from "../interfaces/admin-conversation-repository.js";

// Fixed SQL fragments only; the caller cannot choose tables or columns.
const sections = {
  messages: {
    table: "agent_message",
    columns: "id,run_version AS runVersion,role,kind,tool_name AS toolName,invocation_id AS invocationId,created_at AS createdAt",
    text: ["content", "attachments_json"],
  },
  invocations: {
    table: "numbered_invocations",
    columns: "id,runVersion,invocationId,toolName,status,startedAt,completedAt,createdAt",
    text: ["arguments_json", "result_json", "error_message"],
  },
  events: {
    table: "agent_event",
    columns: "id,run_version AS runVersion,event_type AS eventType,created_at AS createdAt",
    text: ["data_content"],
  },
} as const;

// Combines persisted agent_tool_invocation rows with pre-journal historical tool_result/tool_error
// events that have no matching invocation row so older conversations also show full tool executions.
const legacyEvents = `  FROM agent_event e
  WHERE e.conversation_id = ?
    AND e.event_type IN (${toolEventsSql})
    AND e.event_type IN ('tool_result', 'tool_error')
    AND json_valid(e.data_content)
    AND json_extract(e.data_content, '$.tool') IS NOT NULL
    AND (
      json_extract(e.data_content, '$.invocationId') IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM agent_tool_invocation t2
        WHERE t2.conversation_id = e.conversation_id
          AND t2.invocation_id = json_extract(e.data_content, '$.invocationId')
      )
    )`;

// The synthetic IDs are contiguous, so the total is also the last ID. Never
// decode tool bodies or look up starts just to count diagnostic records.
const invocationCount = `SELECT
  (SELECT COUNT(*) FROM agent_tool_invocation WHERE conversation_id=?) +
  (SELECT COUNT(*) ${legacyEvents}) AS total`;

// Rank only keys. Resolve payloads and the earliest matching start once per
// visible historical record, not twice per invocation in the entire thread.
const INVOCATIONS_CTE = `
WITH raw_keys AS (
  SELECT 1 AS journal, id AS rawId, created_at AS createdAt
  FROM agent_tool_invocation WHERE conversation_id=?
  UNION ALL
  SELECT 0, e.id, e.created_at ${legacyEvents}
), ranked AS (
  SELECT ROW_NUMBER() OVER (ORDER BY createdAt, journal, rawId) AS id, journal, rawId FROM raw_keys
), page AS MATERIALIZED (
  SELECT * FROM ranked WHERE id>? AND id<=? ORDER BY id LIMIT ?
), numbered_invocations AS (
  SELECT p.id, t.run_version AS runVersion, t.invocation_id AS invocationId,
    t.tool_name AS toolName, t.status, t.started_at AS startedAt,
    t.completed_at AS completedAt, t.created_at AS createdAt,
    t.arguments_json, t.result_json, t.error_message
  FROM page p JOIN agent_tool_invocation t ON p.journal=1 AND t.id=p.rawId
  UNION ALL
  SELECT p.id, e.run_version,
    COALESCE(CAST(json_extract(e.data_content, '$.invocationId') AS TEXT), 'legacy-event-' || e.id),
    CAST(json_extract(e.data_content, '$.tool') AS TEXT),
    CASE
      WHEN e.event_type = 'tool_error' OR json_extract(e.data_content, '$.result.ok') = 0 THEN 'FAILED'
      ELSE 'SUCCEEDED'
    END AS status,
    COALESCE(CAST(json_extract(s.data_content, '$.startedAt') AS TEXT), s.created_at, e.created_at),
    e.created_at, e.created_at,
    COALESCE(json_extract(s.data_content, '$.args'), json_extract(s.data_content, '$.request'), '{}'),
    CASE
      WHEN e.event_type = 'tool_result' AND json_type(e.data_content, '$.result') IN ('object', 'array')
        THEN json_extract(e.data_content, '$.result')
      WHEN e.event_type = 'tool_result' AND json_type(e.data_content, '$.result') IS NOT NULL
        THEN json_quote(json_extract(e.data_content, '$.result'))
      ELSE NULL
    END AS result_json,
    CASE
      WHEN e.event_type = 'tool_error' THEN CAST(json_extract(e.data_content, '$.error') AS TEXT)
      WHEN json_extract(e.data_content, '$.result.ok') = 0 THEN CAST(json_extract(e.data_content, '$.result.error') AS TEXT)
      ELSE NULL
    END AS error_message
  FROM page p JOIN agent_event e ON p.journal=0 AND e.id=p.rawId
  LEFT JOIN agent_event s ON s.id=(
    SELECT a.id FROM agent_event a
    WHERE json_extract(e.data_content, '$.invocationId') IS NOT NULL
      AND a.conversation_id=e.conversation_id AND a.run_version=e.run_version
      AND a.event_type='tool_start' AND json_valid(a.data_content)
      AND json_extract(a.data_content, '$.invocationId')=json_extract(e.data_content, '$.invocationId')
    ORDER BY a.id LIMIT 1
  )
)`;

/** Read-only support view; never selects share tokens, credentials or attachment download URLs separately. */
export class D1AdminConversationMapper implements AdminConversationRepository {
  constructor(private readonly db: D1Binding) {}

  async list(query: AdminConversationListQuery): Promise<AdminConversationListPage> {
    const filters: string[] = [];
    const args: (number | string)[] = [];
    if (query.userId !== null) { filters.push("c.user_id=?"); args.push(query.userId); }
    if (query.status !== null) { filters.push("c.status=?"); args.push(query.status); }
    // A title search treats percent and underscore as literal user input.
    if (query.keyword) { filters.push("instr(lower(c.title),lower(?))>0"); args.push(query.keyword); }
    const where = filters.length ? ` WHERE ${filters.join(" AND ")}` : "";
    const results = await this.db.batch([
      this.db.prepare(`SELECT COUNT(*) AS total FROM agent_conversation c${where}`).bind(...args),
      this.db.prepare(`SELECT c.id,c.user_id AS userId,substr(c.title,1,500) AS title,c.status,
        substr(c.error_message,1,1024) AS errorMessage,COALESCE(length(c.error_message),0)>1024 AS errorTruncated,
        c.run_version AS runVersion,c.created_at AS createdAt,c.updated_at AS updatedAt,
        (SELECT COUNT(*) FROM agent_message m WHERE m.conversation_id=c.id) AS messageCount
        FROM agent_conversation c${where} ORDER BY c.id DESC LIMIT ? OFFSET ?`)
        .bind(...args, query.size, (query.page - 1) * query.size),
    ]);
    return { records: results[1].results ?? [], total: Number(results[0].results?.[0]?.total ?? 0), page: query.page, size: query.size };
  }

  async inspect(id: number, query: DiagnosticQuery): Promise<Record<string, unknown> | null> {
    const conversation = await this.db.prepare(`SELECT id,user_id AS userId,title,status,
      error_message AS errorMessage,run_version AS runVersion,
      substr(plan_json,1,65536) AS planJson,length(plan_json)>65536 AS planTruncated,
      created_at AS createdAt,updated_at AS updatedAt FROM agent_conversation WHERE id=?`).bind(id).first();
    if (!conversation) return null;
    if (query.pageOnly && query.untilId !== null) {
      return this.page(id, query, query.untilId);
    }
    const totals = await this.db.batch([
      this.db.prepare(`SELECT COUNT(*) AS total,COALESCE(MAX(id),0) AS upperId FROM agent_message WHERE conversation_id=?`).bind(id),
      this.db.prepare(invocationCount).bind(id, id),
      this.db.prepare(`SELECT COUNT(*) AS total,COALESCE(MAX(id),0) AS upperId FROM agent_event WHERE conversation_id=?`).bind(id),
      this.db.prepare(`SELECT run_version AS runVersion,dispatched_at AS dispatchedAt,created_at AS createdAt
        FROM agent_turn WHERE conversation_id=? ORDER BY run_version DESC LIMIT 20`).bind(id),
    ]);
    const keys = Object.keys(sections);
    const counts = Object.fromEntries(keys.map((key, index) => [key, Number(totals[index].results?.[0]?.total ?? 0)]));
    const upperIds = Object.fromEntries(keys.map((key, index) => [key, key === "invocations" ? counts.invocations : Number(totals[index].results?.[0]?.upperId ?? 0)]));
    const untilId = Math.min(query.untilId ?? upperIds[query.section], upperIds[query.section]);
    return { conversation, counts, upperIds, turns: totals[3].results ?? [], ...await this.page(id, query, untilId) };
  }

  private async page(id: number, query: DiagnosticQuery, untilId: number) {
    // After the first export page, seek directly into the primary key range.
    // The conversation/run index otherwise sorts the entire thread on every page.
    const seek = query.pageOnly && query.afterId > 0 && query.section === "events" ? " NOT INDEXED" : "";
    const section = sections[query.section];
    const textColumns = section.text.map(column => `substr(${column},1,65536) AS ${column}`).join(",");
    const truncated = section.text.map(column => `COALESCE(length(${column}),0)>65536`).join(" OR ");
    const result = query.section === "invocations"
      ? await this.db.prepare(`${INVOCATIONS_CTE} SELECT ${section.columns},${textColumns},(${truncated}) AS truncated
          FROM numbered_invocations ORDER BY id`)
          .bind(id, id, query.afterId, untilId, query.limit + 1).all()
      : await this.db.prepare(`SELECT ${section.columns},${textColumns},(${truncated}) AS truncated
          FROM ${section.table}${seek} WHERE conversation_id=? AND id>? AND id<=? ORDER BY id LIMIT ?`)
          .bind(id, query.afterId, untilId, query.limit + 1).all();
    const rows = result.results ?? [];
    const records = rows.slice(0, query.limit);
    return { section: query.section, records, untilId,
      nextAfterId: rows.length > query.limit ? Number(records[records.length - 1].id) : null,
      fieldLimit: 65536, generatedAt: new Date().toISOString() };
  }
}
