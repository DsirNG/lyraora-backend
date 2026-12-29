import { needsBackgroundTurn } from "../services/agent-turn-transport.js";
import { isEffort, type ReasoningMode } from "../reasoning.js";
import { replayDelay, replayPage } from "../services/agent-replay.js";
import { MAX_MESSAGE_BYTES, MAX_MESSAGE_LENGTH, MAX_MESSAGE_ATTACHMENTS } from "../interfaces/agent-message-limits.js";
import { adminObject, apiError, jsonResponse } from "@dinqor/worker-runtime";
import { AgentRunService, ResponseError } from "../services/agent-run-service.js";
import type { AgentRunDispatcher, AgentTurnMessage } from "../agent-run-dispatcher.js";
import type { WorkerExecutionContextLike } from "@dinqor/worker-runtime";
import type { AgentLanguagePreferences } from "../services/response-language.js";

type UserResolver = () => Promise<number | Response>;

const validTurnId = (id: unknown): id is string => typeof id === "string" && /^[a-zA-Z0-9_-]{16,100}$/.test(id);

interface TurnRequest extends AgentLanguagePreferences {
  edit?: { messageId: number; version: number };
  clientTurnId?: string;
  content: string;
  attachments: unknown[];
  deepThinking: ReasoningMode;
}


function success(data: unknown): Response {
  return jsonResponse({ code: 200, message: "success", data });
}

function conversationResponse(row: Record<string, unknown>) {
  const completedAt = typeof row.lastCompletedAt === "string" ? Date.parse(row.lastCompletedAt) : NaN;
  const readAt = typeof row.lastReadAt === "string" ? Date.parse(row.lastReadAt) : NaN;
  return {
    ...row,
    unread: Number.isFinite(completedAt) && (!Number.isFinite(readAt) || readAt < completedAt),
  };
}

async function readTurnRequest(request: Request): Promise<TurnRequest | Response> {
  const body = await adminObject(request, MAX_MESSAGE_BYTES);
  if (body instanceof Response) return body;
  if (body.clientTurnId !== undefined && !validTurnId(body.clientTurnId)) return apiError(400, "轮次标识无效");
  if (body.content !== undefined && body.content !== null && typeof body.content !== "string") {
    return apiError(400, "请求内容格式不正确");
  }
  for (const selection of [body.requestedTools,body.requestedCapabilities]) {
    if (selection !== undefined && (!Array.isArray(selection) ||
        selection.some(name=>typeof name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)))) {
      return apiError(400,"工具名称无效");
    }
  }
  const content = typeof body.content === "string" ? body.content.trim() : "";
  let edit: TurnRequest["edit"];
  if (body.edit !== undefined) {
    const input = body.edit as Record<string, unknown> | null;
    if (!input || !Number.isSafeInteger(input.messageId) || Number(input.messageId) <= 0 ||
        !Number.isSafeInteger(input.version) || Number(input.version) < 0 || !body.clientTurnId || !content) {
      return apiError(400, "编辑请求无效");
    }
    edit = { messageId: Number(input.messageId), version: Number(input.version) };
  }
  if (content.length > MAX_MESSAGE_LENGTH) return apiError(400, "消息内容不能超过 " + MAX_MESSAGE_LENGTH + " 个字符");
  if ((body.reasoningEffort !== undefined && !isEffort(body.reasoningEffort)) || (body.deepThinking !== undefined && typeof body.deepThinking !== "boolean")) {
    return apiError(400, "请求内容格式不正确");
  }
  let model: string | undefined;
  if (body.model !== undefined && body.model !== null) {
    if (typeof body.model !== "string" || body.model.trim().length > 100) {
      return apiError(400, "模型名称无效");
    }
    if (body.model.trim()) model = body.model.trim();
  }
  if ((body.locale !== undefined && body.locale !== "zh" && body.locale !== "en")
    || (body.replyLanguage !== undefined && (typeof body.replyLanguage !== "string" || !["auto", "zh", "en"].includes(body.replyLanguage)))) {
    return apiError(400, "Invalid language preference");
  }
  let timeZone: string | undefined;
  if (body.timeZone !== undefined) {
    if (typeof body.timeZone !== "string" || body.timeZone.length > 80) return apiError(400, "Invalid time zone");
    try { timeZone = new Intl.DateTimeFormat("en", { timeZone: body.timeZone }).resolvedOptions().timeZone; }
    catch { return apiError(400, "Invalid time zone"); }
  }
  if (body.attachments !== undefined && body.attachments !== null
    && (!Array.isArray(body.attachments) || body.attachments.length > MAX_MESSAGE_ATTACHMENTS)) {
    return apiError(400, "附件信息无效");
  }
  const attachments = Array.isArray(body.attachments) ? body.attachments : [];
  if (!content && attachments.length === 0) return apiError(400, "消息内容和附件不能同时为空");
  return {
    requestedTools: body.requestedTools as string[] | undefined,
    requestedCapabilities: body.requestedCapabilities as string[] | undefined,
    content, attachments, edit, clientTurnId: body.clientTurnId, deepThinking: body.reasoningEffort ?? (body.deepThinking === true),
    locale: body.locale as AgentLanguagePreferences["locale"],
    replyLanguage: body.replyLanguage as AgentLanguagePreferences["replyLanguage"],
    timeZone,
    ...(model ? { model } : {}),
  };
}

function sseFrame(id: number | null, eventType: string, data: unknown): string {
  const idLine = id === null ? "" : `id: ${id}\n`;
  const body = typeof data === "string" ? data : JSON.stringify(data);
  const dataLines = body.split(/\r?\n/).map((line) => `data: ${line}`).join("\n");
  return `${idLine}event: ${eventType}\n${dataLines}\n\n`;
}

function eventData(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function timestampedEventData(value: string, createdAt: string): unknown {
  const data = eventData(value);
  return data && typeof data === "object" && !Array.isArray(data)
    ? { ...(data as Record<string, unknown>), eventAt: createdAt }
    : data;
}

const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  "x-accel-buffering": "no",
};

/**
 * Mirrors one run version's durable event log as SSE. The log is the source of truth,
 * so this works both for reconnecting clients and for turns executed by a queue consumer
 * that no request owns.
 */
function eventsResponse(
  service: AgentRunService,
  userId: number,
  conversationId: number,
  runVersion: number,
  cursor: number,
  acknowledge: boolean,
): Response {
  let open = true;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();
      let lastHeartbeat = Date.now();
      let nextId = Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0;
      try {
        if (acknowledge) controller.enqueue(encoder.encode(sseFrame(null, "accepted", { runVersion, background: true })));
        let draining = false, emptyPages = 0;
        while (open) {
          const {events, running} = await replayPage(service, userId, conversationId, runVersion, nextId);
          if (!open) break;
          emptyPages = events.length ? 0 : emptyPages + 1;
          for (const event of events) {
            if (event.id <= nextId) continue;
            nextId = event.id;
            controller.enqueue(encoder.encode(sseFrame(
              event.id,
              event.eventType,
              timestampedEventData(event.dataContent, event.createdAt ?? new Date().toISOString()),
            )));
          }
          if (events.length >= 100) continue;
          if (draining) break;
          if (!running) {
            // A terminal batch can commit between the page read and the status read.
            // Drain from the cursor once more, including all full pages.
            draining = true;
            continue;
          }
          if (Date.now() - lastHeartbeat >= 15_000) {
            controller.enqueue(encoder.encode(": heartbeat\n\n"));
            lastHeartbeat = Date.now();
          }
          await new Promise((resolve) => setTimeout(resolve, replayDelay(emptyPages)));
        }
      } catch {
        // The durable event log remains available to a later reconnect.
      } finally {
        if (open) {
          open = false;
          controller.close();
        }
      }
    },
    cancel() {
      open = false;
    },
  });
  return new Response(stream, { headers: SSE_HEADERS });
}

function streamResponse(
  run: (sink: (id: number, eventType: string, data: unknown) => void) => Promise<unknown>,
  context?: WorkerExecutionContextLike,
  runVersion?: number,
  conversationId?: number,
): Response {
  let open = true;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let disconnectLogged = false;
  const stopHeartbeat = () => { if (heartbeat) clearInterval(heartbeat); };
  // The turn keeps running in waitUntil, but the runtime only grants it a short
  // grace period once the response ends, so record when the viewer went away.
  const noteDisconnect = (reason: string) => {
    if (disconnectLogged) return;
    disconnectLogged = true;
    console.warn("agent.stream.client-disconnected", { conversationId, runVersion, reason });
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      const safeEnqueue = (chunk: string): boolean => {
        if (!open) return false;
        try {
          controller.enqueue(encoder.encode(chunk));
          return true;
        } catch {
          open = false;
          stopHeartbeat();
          noteDisconnect("enqueue-failed");
          return false;
        }
      };
      const safeClose = () => {
        if (!open) return;
        open = false;
        stopHeartbeat();
        try {
          controller.close();
        } catch {
          // Client stream already closed or errored; durable D1 events remain queryable via /events.
        }
      };
      // Acknowledge the claimed turn before model setup or the first persisted model event.
      safeEnqueue(sseFrame(null, "accepted", { runVersion }));
      heartbeat = setInterval(() => {
        safeEnqueue(": heartbeat\n\n");
      }, 15_000);
      const execution = run((id, eventType, data) => {
        if (!safeEnqueue(sseFrame(id, eventType, data))) return;
        // Billing and cleanup stay in waitUntil, while clients can finish on
        // the durable terminal event without waiting for those network calls.
        if (eventType === "complete" || eventType === "error") {
          safeClose();
        }
      }).catch(() => {
        safeEnqueue(sseFrame(null, "error", "智能体服务暂不可用"));
      }).finally(() => {
        stopHeartbeat();
        safeClose();
      });
      context?.waitUntil(execution);
    },
    cancel() {
      const wasOpen = open;
      open = false;
      stopHeartbeat();
      if (wasOpen) noteDisconnect("client-cancel");
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  });
}

function positiveId(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Enqueues a claimed turn with one short synchronous retry and an optional background
 * follow-up before falling back to the minute-cron outbox. Every attempt reuses the
 * exact same `(conversationId, runVersion)` message so `claimRunLease` fences duplicates.
 */
export async function enqueueTurnWithRetry(
  dispatcher: AgentRunDispatcher,
  message: AgentTurnMessage,
  service: Pick<AgentRunService, "hasDispatchOutbox" | "markDispatched">,
  scheduleBackground?: (task: Promise<unknown>) => void,
  options: { syncRetryDelayMs?: number; backgroundRetryDelayMs?: number } = {},
): Promise<{ queued: boolean; outboxFallback: boolean; threw: boolean; attempts: number }> {
  const syncDelay = options.syncRetryDelayMs ?? 150;
  const bgDelay = options.backgroundRetryDelayMs ?? 1_500;
  let attempts = 0;
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    attempts = attempt;
    try {
      const queued = await dispatcher.enqueue(message);
      if (queued) {
        await service.markDispatched?.(message.conversationId, message.runVersion).catch(() => {});
      }
      return { queued, outboxFallback: false, threw: false, attempts };
    } catch (error) {
      lastError = error;
      if (attempt === 1) {
        console.warn("agent.run.enqueue-retry", {
          conversationId: message.conversationId,
          runVersion: message.runVersion,
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
        if (syncDelay > 0) await delay(syncDelay);
      }
    }
  }
  console.error("agent.run.enqueue-failed", {
    conversationId: message.conversationId,
    runVersion: message.runVersion,
    attempts,
    errorName: lastError instanceof Error ? lastError.name : "UnknownError",
    errorMessage: lastError instanceof Error ? lastError.message : String(lastError),
  });
  if (dispatcher.mode === "queue" && service.hasDispatchOutbox?.()) {
    if (scheduleBackground) {
      scheduleBackground((async () => {
        if (bgDelay > 0) await delay(bgDelay);
        try {
          if (await dispatcher.enqueue(message)) {
            await service.markDispatched?.(message.conversationId, message.runVersion).catch(() => {});
          }
        } catch {
          // Durable outbox sweep remains the authoritative fallback.
        }
      })());
    }
    return { queued: false, outboxFallback: true, threw: true, attempts };
  }
  return { queued: false, outboxFallback: false, threw: true, attempts };
}

export async function handleAgentRunRequest(
  request: Request,
  service: AgentRunService,
  resolveUser: UserResolver,
  context?: WorkerExecutionContextLike,
  dispatcher?: AgentRunDispatcher,
): Promise<Response | null> {
  const url = new URL(request.url);
  const match = url.pathname.match(/^\/api\/agent\/conversations\/(\d+)\/(messages(?:\/stream)?|events|cancel|context)$/);
  if (!match) return null;
  const conversationId = positiveId(match[1]);
  if (!conversationId) return apiError(400, "会话 ID 无效");
  const action = match[2];
  const allowed = (action === "messages" && request.method === "POST")
    || (action === "messages/stream" && request.method === "POST")
    || (action === "events" && request.method === "GET")
    || (action === "context" && (request.method === "GET" || request.method === "POST"))
    || (action === "cancel" && request.method === "POST");
  if (!allowed) return null;

  const userId = await resolveUser();
  if (userId instanceof Response) return userId;

  try {
    if (action === "context") {
      const result = await service.context(userId, conversationId, request.method === "POST");
      return result ? success(result) : apiError(404, "会话不存在");
    }
    if (action === "cancel") {
      const raw = await request.text();
      if (raw.length > 1024) return apiError(413, "请求内容过大");
      let target: unknown;
      try { target = raw.trim() ? JSON.parse(raw) : {}; }
      catch { return apiError(400, "请求内容格式不正确"); }
      if (!target || typeof target !== "object" || Array.isArray(target)) return apiError(400, "请求内容格式不正确");
      const { runVersion, clientTurnId } = target as Record<string, unknown>;
      if (runVersion !== undefined && (typeof runVersion !== "number" || !Number.isSafeInteger(runVersion) || runVersion < 1)) return apiError(400, "轮次无效");
      if (clientTurnId !== undefined && !validTurnId(clientTurnId)) return apiError(400, "轮次标识无效");
      const row = await service.cancelTurn(userId, conversationId, { runVersion, clientTurnId });
      return row ? success(conversationResponse(row as unknown as Record<string, unknown>))
        : apiError(404, "会话不存在");
    }

    if (action === "events") {
      const conversation = await service.getConversation(userId, conversationId);
      if (!conversation) return apiError(404, "会话不存在");
      const requestedRun = url.searchParams.get("runVersion");
      if (requestedRun && requestedRun !== String(conversation.runVersion)) {
        return apiError(409, "本轮对话已结束或被替代");
      }
      const headerCursor = request.headers.get("last-event-id");
      const queryCursor = url.searchParams.get("afterEventId");
      const cursorText = headerCursor?.trim() || queryCursor || "0";
      const cursor = /^\d+$/.test(cursorText) ? Number(cursorText) : 0;
      return eventsResponse(service, userId, conversationId, conversation.runVersion, cursor, false);
    }

    if (action === "messages" && url.searchParams.has("steer")) {
      const raw = await request.text();
      if (raw.length > 16000) return apiError(413, "补充指令过长");
      let body: unknown;
      try { body = JSON.parse(raw); } catch { return apiError(400, "请求内容格式不正确"); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return apiError(400, "请求内容格式不正确");
      const { instruction, runVersion, clientTurnId } = body as Record<string, unknown>;
      if (typeof instruction !== "string" || !instruction.trim() || instruction.length > 2000 ||
          !validTurnId(clientTurnId) || typeof runVersion !== "number" || !Number.isSafeInteger(runVersion) || runVersion < 1)
        return apiError(400, "补充指令或轮次无效");
      return success(await service.steerTurn(userId, conversationId, runVersion, clientTurnId, instruction.trim()));
    }

    const turnRequest = await readTurnRequest(request);
    if (turnRequest instanceof Response) return turnRequest;
    const language: AgentLanguagePreferences = {
      ...(turnRequest.requestedTools?.length && {requestedTools:turnRequest.requestedTools}),
      ...(turnRequest.requestedCapabilities?.length && {requestedCapabilities:turnRequest.requestedCapabilities}),
      locale: turnRequest.locale, replyLanguage: turnRequest.replyLanguage, timeZone: turnRequest.timeZone,
      ...(turnRequest.model ? { model: turnRequest.model } : {}),
    };
    const content = turnRequest.content || "请分析我上传的附件。";
    const background = action === "messages/stream" && dispatcher?.mode === "queue" && needsBackgroundTurn(turnRequest);
    const runVersion = await service.claimTurn(userId, conversationId, content, turnRequest.attachments, {
      clientTurnId: turnRequest.clientTurnId,
      ...(turnRequest.edit && { editMessageId: turnRequest.edit.messageId, expectedVersion: turnRequest.edit.version }),
      dispatch: background ? { deepThinking: turnRequest.deepThinking, language } : undefined,
    });
    const scheduleBackground = context ? (task: Promise<unknown>) => context.waitUntil(task) : undefined;
    if (action === "messages/stream") {
      if (background && dispatcher) {
        const dispatchOutcome = await enqueueTurnWithRetry(
          dispatcher,
          { userId, conversationId, runVersion, deepThinking: turnRequest.deepThinking, language },
          service,
          scheduleBackground,
        );
        if (dispatchOutcome.queued || dispatchOutcome.outboxFallback) {
          return eventsResponse(service, userId, conversationId, runVersion, 0, true);
        }
        if (dispatchOutcome.threw) {
          // Compatibility fallback for pre-outbox executors when enqueue threw without outbox support.
          await service.failTurn(userId, conversationId, runVersion, "任务被中断（连接断开或服务异常），请重试。").catch(() => {});
          return apiError(503, "智能体服务暂不可用");
        }
      }
      return streamResponse(async (sink) => service.executeTurn(
        userId, conversationId, runVersion, sink, turnRequest.deepThinking, undefined, language, scheduleBackground, undefined, undefined,
      ), context, runVersion, conversationId);
    }

    let failure: string | null = null;
    const result = await service.executeTurn(userId, conversationId, runVersion, (_id, eventType, data) => {
      if (eventType === "error" && typeof data === "string") failure = data;
    }, turnRequest.deepThinking, undefined, language, scheduleBackground, undefined, undefined);
    return result.ok ? success(runVersion) : apiError(503, failure || "智能体执行失败，请稍后重试");
  } catch (error) {
    if (error instanceof ResponseError) return apiError(error.status, error.message);
    // 预期外的失败要留痕：否则上游只看到通用 503，无法判断卡在哪一步。
    console.error("agent.run.request-failed", {
      action,
      conversationId,
      userId,
      errorName: error instanceof Error ? error.name : "UnknownError",
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return apiError(503, "智能体服务暂不可用");
  }
}
