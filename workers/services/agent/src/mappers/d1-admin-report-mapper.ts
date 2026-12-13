import type { D1Binding, AdminReportQuery } from "@dinqor/worker-runtime";
import type { AdminReportRepository } from "../interfaces/admin-report-repository.js";
/** Returns operational metadata only; private messages, task bodies and provider payloads are never selected. */
export class D1AdminReportMapper implements AdminReportRepository {
  constructor(private readonly db: D1Binding) {}
  async report(q: AdminReportQuery): Promise<Record<string, unknown>> {
    const filter = q.userId === null ? "" : " AND c.user_id=?";
    const baseArgs = [q.start, q.end, ...(q.userId === null ? [] : [q.userId])];
    if (q.scope === "search") {
      const cte = `WITH search_calls AS (
        SELECT t.id AS id, c.user_id AS userId, t.tool_name AS kind, t.status AS status,
               t.created_at AS createdAt, t.completed_at AS completedAt
          FROM agent_tool_invocation t
          JOIN agent_conversation c ON c.id = t.conversation_id
         WHERE t.created_at >= ? AND t.created_at < ?${filter}
           AND t.tool_name IN ('search_web','read_webpage','search_images')
        UNION ALL
        SELECT e.id AS id, c.user_id AS userId, json_extract(e.data_content,'$.tool') AS kind,
               CASE WHEN EXISTS (
                 SELECT 1 FROM agent_event err
                  WHERE err.conversation_id = e.conversation_id
                    AND err.run_version = e.run_version
                    AND err.event_type = 'tool_error'
                    AND json_extract(err.data_content,'$.invocationId') = json_extract(e.data_content,'$.invocationId')
               ) THEN 'FAILED' ELSE 'SUCCEEDED' END AS status,
               e.created_at AS createdAt, e.created_at AS completedAt
          FROM agent_event e
          JOIN agent_conversation c ON c.id = e.conversation_id
         WHERE e.event_type = 'tool_start'
           AND json_extract(e.data_content,'$.tool') IN ('search_web','read_webpage','search_images')
           AND e.created_at >= ? AND e.created_at < ?${filter}
           AND NOT EXISTS (
             SELECT 1 FROM agent_tool_invocation t2
              WHERE t2.invocation_id = json_extract(e.data_content,'$.invocationId')
           )
      )`;
      const unionArgs = [...baseArgs, ...baseArgs];
      const results = await this.db.batch([
        this.db.prepare(
          `SELECT COUNT(*) AS messages, COUNT(DISTINCT c.user_id) AS activeUsers
             FROM agent_message m JOIN agent_conversation c ON c.id = m.conversation_id
            WHERE m.role = 'user' AND m.created_at >= ? AND m.created_at < ?${filter}`,
        ).bind(...baseArgs),
        this.db.prepare(
          `${cte} SELECT kind AS feature, COUNT(*) AS calls,
                         SUM(status = 'FAILED') AS failed, SUM(status = 'SUCCEEDED') AS succeeded
                    FROM search_calls GROUP BY kind ORDER BY calls DESC LIMIT 40`,
        ).bind(...unionArgs),
        this.db.prepare(
          `${cte} SELECT id, userId, kind, status, createdAt, completedAt
                    FROM search_calls ORDER BY createdAt DESC, id DESC LIMIT ? OFFSET ?`,
        ).bind(...unionArgs, q.size, q.offset),
        this.db.prepare(`${cte} SELECT COUNT(*) AS total FROM search_calls`).bind(...unionArgs),
        this.db.prepare(
          `SELECT substr(m.created_at,1,10) AS day, COUNT(DISTINCT c.user_id) AS activeUsers, COUNT(*) AS messages
             FROM agent_message m JOIN agent_conversation c ON c.id = m.conversation_id
            WHERE m.role = 'user' AND m.created_at >= ? AND m.created_at < ?${filter}
            GROUP BY day ORDER BY day`,
        ).bind(...baseArgs),
      ]);
      return {
        summary: Object.fromEntries(
          Object.entries(results[0].results?.[0] ?? {}).map(([key, value]) => [key, Number(value ?? 0)]),
        ),
        breakdown: results[1].results ?? [],
        records: results[2].results ?? [],
        total: Number(results[3].results?.[0]?.total ?? 0),
        trend: results[4].results ?? [],
        supplierBalance: null,
      };
    }
    const tools = "";
    const args = baseArgs;
    const results = await this.db.batch([
      this.db
        .prepare(
          `SELECT COUNT(*) AS messages,COUNT(DISTINCT c.user_id) AS activeUsers FROM agent_message m JOIN agent_conversation c ON c.id=m.conversation_id WHERE m.role='user' AND m.created_at>=? AND m.created_at<?${filter}`,
        )
        .bind(...args),
      this.db
        .prepare(
          `SELECT t.tool_name AS feature,COUNT(*) AS calls,SUM(t.status='FAILED') AS failed,SUM(t.status='SUCCEEDED') AS succeeded FROM agent_tool_invocation t JOIN agent_conversation c ON c.id=t.conversation_id WHERE t.created_at>=? AND t.created_at<?${filter}${tools} GROUP BY t.tool_name ORDER BY calls DESC LIMIT 40`,
        )
        .bind(...args),
      this.db
        .prepare(
          `SELECT t.id,c.user_id AS userId,t.tool_name AS kind,t.status,t.created_at AS createdAt,t.completed_at AS completedAt FROM agent_tool_invocation t JOIN agent_conversation c ON c.id=t.conversation_id WHERE t.created_at>=? AND t.created_at<?${filter}${tools} ORDER BY t.id DESC LIMIT ? OFFSET ?`,
        )
        .bind(...args, q.size, q.offset),
      this.db
        .prepare(
          `SELECT COUNT(*) AS total FROM agent_tool_invocation t JOIN agent_conversation c ON c.id=t.conversation_id WHERE t.created_at>=? AND t.created_at<?${filter}${tools}`,
        )
        .bind(...args),
      this.db
        .prepare(
          `SELECT substr(m.created_at,1,10) AS day,COUNT(DISTINCT c.user_id) AS activeUsers,COUNT(*) AS messages FROM agent_message m JOIN agent_conversation c ON c.id=m.conversation_id WHERE m.role='user' AND m.created_at>=? AND m.created_at<?${filter} GROUP BY day ORDER BY day`,
        )
        .bind(...args),
    ]);
    return {
      summary: Object.fromEntries(
        Object.entries(results[0].results?.[0] ?? {}).map(([key, value]) => [
          key,
          Number(value ?? 0),
        ]),
      ),
      breakdown: results[1].results ?? [],
      records: results[2].results ?? [],
      total: Number(results[3].results?.[0]?.total ?? 0),
      trend: results[4].results ?? [],
      supplierBalance: null,
    };
  }

  async generationTasks(q: AdminReportQuery): Promise<Record<string, unknown>> {
    const userFilter = q.userId === null ? "" : " AND c.user_id=?";
    const args = [q.start, q.end, ...(q.userId === null ? [] : [q.userId])];
    const [rows, total] = await this.db.batch([
      this.db.prepare(`
        SELECT e.id, c.user_id AS userId, c.id AS conversationId, e.run_version AS runVersion,
          c.status AS conversationStatus, c.run_version AS currentRunVersion, c.error_message AS conversationError,
          json_extract(e.data_content,'$.invocationId') AS invocationId,
          json_extract(e.data_content,'$.tool') AS tool,
          json_extract(e.data_content,'$.requestedCount') AS requestedCount,
          json_extract(e.data_content,'$.request') AS request,
          json_extract(e.data_content,'$.startedAt') AS eventStartedAt,
          e.created_at AS createdAt,
          (SELECT json_group_array(json(trace_json)) FROM (SELECT trace_json FROM agent_image_http_trace h
            WHERE h.conversation_id=e.conversation_id AND h.run_version=e.run_version
            AND h.invocation_id=json_extract(e.data_content,'$.invocationId') ORDER BY h.id LIMIT 50)) AS httpTrace,
          t.status AS invocationStatus,
          t.arguments_json AS invocationArguments,
          t.result_json AS invocationResult,
          t.error_message AS invocationError,
          t.started_at AS invocationStartedAt,
          t.completed_at AS invocationCompletedAt,
          (SELECT r.event_type FROM agent_event r
            WHERE r.conversation_id=e.conversation_id AND r.run_version=e.run_version
              AND r.event_type IN ('tool_result','tool_error')
              AND json_extract(r.data_content,'$.invocationId')=json_extract(e.data_content,'$.invocationId')
            ORDER BY r.id DESC LIMIT 1) AS outcomeEventType,
          (SELECT r.data_content FROM agent_event r
            WHERE r.conversation_id=e.conversation_id AND r.run_version=e.run_version
              AND r.event_type IN ('tool_result','tool_error')
              AND json_extract(r.data_content,'$.invocationId')=json_extract(e.data_content,'$.invocationId')
            ORDER BY r.id DESC LIMIT 1) AS outcome,
          (SELECT r.created_at FROM agent_event r
            WHERE r.conversation_id=e.conversation_id AND r.run_version=e.run_version
              AND r.event_type IN ('tool_result','tool_error')
              AND json_extract(r.data_content,'$.invocationId')=json_extract(e.data_content,'$.invocationId')
            ORDER BY r.id DESC LIMIT 1) AS outcomeCreatedAt,
          (SELECT err.data_content FROM agent_event err
            WHERE err.conversation_id=e.conversation_id AND err.run_version=e.run_version
              AND err.event_type='error'
            ORDER BY err.id DESC LIMIT 1) AS turnError
        FROM agent_event e
        JOIN agent_conversation c ON c.id=e.conversation_id
        LEFT JOIN agent_tool_invocation t
          ON t.conversation_id=e.conversation_id
          AND t.invocation_id=json_extract(e.data_content,'$.invocationId')
        WHERE e.event_type='tool_start' AND json_extract(e.data_content,'$.tool') IN ('image_generate','image_edit')
          AND e.created_at>=? AND e.created_at<?${userFilter}
        ORDER BY e.id DESC LIMIT ? OFFSET ?
      `).bind(...args, q.size, q.offset),
      this.db.prepare(`
        SELECT COUNT(*) AS total FROM agent_event e
        JOIN agent_conversation c ON c.id=e.conversation_id
        WHERE e.event_type='tool_start' AND json_extract(e.data_content,'$.tool') IN ('image_generate','image_edit')
          AND e.created_at>=? AND e.created_at<?${userFilter}
      `).bind(...args),
    ]);
    const parseJsonValue = (raw: unknown): unknown => {
      if (raw === null || raw === undefined) return null;
      if (typeof raw !== "string") return raw;
      const trimmed = raw.trim();
      if (!trimmed) return null;
      try { return JSON.parse(trimmed); } catch { return raw; }
    };
    const asObject = (value: unknown): Record<string, unknown> | null =>
      value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

    return {
      records: (rows.results ?? []).map((row) => {
        const parsedRequest = parseJsonValue(row.request) ?? parseJsonValue(row.invocationArguments);
        const parsedOutcome = asObject(parseJsonValue(row.outcome));
        const parsedInvocationResult = asObject(parseJsonValue(row.invocationResult));
        const parsedTurnError = parseJsonValue(row.turnError);
        const turnErrorText = typeof parsedTurnError === "string" && parsedTurnError.trim() ? parsedTurnError.trim() : null;

        const outcomeResult = asObject(parsedOutcome?.result) ?? parsedInvocationResult;
        const outcomeErrorText = typeof parsedOutcome?.error === "string" && parsedOutcome.error.trim()
          ? parsedOutcome.error.trim()
          : (typeof outcomeResult?.error === "string" && outcomeResult.error.trim() ? outcomeResult.error.trim() : null);
        const invocationErrorText = typeof row.invocationError === "string" && row.invocationError.trim()
          ? row.invocationError.trim()
          : null;
        const conversationErrorText = typeof row.conversationError === "string" && row.conversationError.trim()
          ? row.conversationError.trim()
          : null;

        const invStatus = typeof row.invocationStatus === "string" ? row.invocationStatus.toUpperCase() : "";
        const turnStillRunning = row.conversationStatus === "running"
          && Number(row.runVersion) === Number(row.currentRunVersion);

        let status: "SUCCEEDED" | "FAILED" | "CANCELLED" | "RUNNING";
        if (invStatus === "CANCELLED") {
          status = "CANCELLED";
        } else if (invStatus === "FAILED") {
          status = "FAILED";
        } else if (row.outcomeEventType === "tool_error" || Boolean(outcomeErrorText) || outcomeResult?.ok === false) {
          status = "FAILED";
        } else if (invStatus === "SUCCEEDED" || (outcomeResult && (outcomeResult.url || Array.isArray(outcomeResult.images) || outcomeResult.ok === true))) {
          status = "SUCCEEDED";
        } else if (!turnStillRunning) {
          status = "FAILED";
        } else {
          status = "RUNNING";
        }

        const errorMessage = invocationErrorText
          || outcomeErrorText
          || (!turnStillRunning && status === "FAILED"
            ? (turnErrorText || conversationErrorText || "任务已中断或未返回结果")
            : null);

        const startedAt = (typeof row.invocationStartedAt === "string" && row.invocationStartedAt)
          || (typeof row.eventStartedAt === "string" && row.eventStartedAt)
          || (typeof row.createdAt === "string" ? row.createdAt : null);
        const completedAt = (typeof row.invocationCompletedAt === "string" && row.invocationCompletedAt)
          || (typeof row.outcomeCreatedAt === "string" && row.outcomeCreatedAt)
          || null;
        const startMs = startedAt ? Date.parse(startedAt) : NaN;
        const endMs = completedAt ? Date.parse(completedAt) : NaN;
        const durationMs = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
          ? endMs - startMs
          : null;

        const synthesizedOutcome = parsedOutcome
          ? {
              ...parsedOutcome,
              ...(outcomeResult ? { result: outcomeResult } : {}),
              ...(errorMessage && !parsedOutcome.error ? { error: errorMessage } : {}),
            }
          : (outcomeResult || errorMessage)
            ? {
                tool: row.tool,
                invocationId: row.invocationId,
                ...(outcomeResult ? { result: outcomeResult } : {}),
                ...(errorMessage ? { error: errorMessage } : {}),
              }
            : null;

        return {
          id: row.id,
          userId: row.userId,
          conversationId: row.conversationId,
          runVersion: row.runVersion,
          invocationId: row.invocationId,
          tool: row.tool,
          requestedCount: row.requestedCount ?? 1,
          status,
          errorMessage,
          startedAt,
          completedAt,
          durationMs,
          createdAt: row.createdAt,
          httpTrace: parseJsonValue(row.httpTrace),
          request: parsedRequest,
          outcome: synthesizedOutcome,
        };
      }),
      total: Number(total.results?.[0]?.total ?? 0),
    };
  }
}
