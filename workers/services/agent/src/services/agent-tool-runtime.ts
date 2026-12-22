import type { AgentToolDefinition } from "./agent-tool-registry.js";
import { validateAgainstJsonSchema } from "./agent-json-schema.js";

const DEFAULT_TOOL_TIMEOUT_MS = 90_000;

export interface AgentToolContext {
  userId: number;
  conversationId: number;
  runVersion: number;
  invocationId: string;
  idempotencyKey: string;
  signal: AbortSignal;
  reportProgress?: () => void;
}

export interface AgentToolResult {
  ok: boolean;
  data?: unknown;
  answer?: string;
  artifacts?: unknown[];
  links?: unknown[];
  retryable?: boolean;
  errorCode?: string;
}

export interface AgentToolRuntimeMetadata {
  readOnly?: boolean;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  approvalPolicy?: "none" | "session" | "always" | "conditional";
  requiresApproval?: (args: Record<string, unknown>, context: AgentToolContext) => Promise<boolean> | boolean;
}

export interface AgentTool {
  definition(): AgentToolDefinition & AgentToolRuntimeMetadata;
  execute(context: AgentToolContext, args: Record<string, unknown>): Promise<AgentToolResult>;
}

export interface AgentToolCall {
  name: string;
  arguments: unknown;
  invocationId?: string;
}

/** The approval owner constructs this from the accepted snapshot, never from model output. */
export function scopedBatchGrant(
  owner: Pick<AgentToolContext,"userId"|"conversationId"|"runVersion">,
  expiresAt: number,
  approved: readonly AgentToolCall[],
) {
  const {userId,conversationId,runVersion} = owner;
  const snapshot = new Map<string,string>();
  for (const call of approved) {
    if (!call.invocationId || snapshot.has(call.invocationId)) throw new Error("Invalid approved invocation");
    snapshot.set(call.invocationId,JSON.stringify([call.name,call.arguments]));
  }
  return (call:AgentToolCall, context:AgentToolContext) =>
    Number.isFinite(expiresAt) && Date.now() < expiresAt &&
    userId === context.userId && conversationId === context.conversationId && runVersion === context.runVersion &&
    call.invocationId === context.invocationId &&
    snapshot.get(context.invocationId) === JSON.stringify([call.name,call.arguments]);
}

export interface AgentToolExecutionHooks {
  approvedScope?: ReturnType<typeof scopedBatchGrant>;
  onStart?(call: AgentToolCall, context: AgentToolContext): Promise<void> | void;
  onResult?(call: AgentToolCall, result: AgentToolResult, context: AgentToolContext): Promise<void> | void;
  onError?(call: AgentToolCall, error: unknown, context: AgentToolContext): Promise<void> | void;
  requiresApproval?(tool: AgentTool, call: AgentToolCall, context: AgentToolContext): Promise<boolean> | boolean;
  defaultDenyWrites?: boolean;
  timeoutMs?: number;
}

export class AgentToolExecutionError extends Error {
  constructor(readonly code: string, message: string, readonly retryable = false) {
    super(message);
    this.name = "AgentToolExecutionError";
  }
}

/** Single execution boundary for built-in and dynamically discovered tools. */
export class AgentToolExecutionPipeline {
  constructor(
    private readonly tools: Map<string, AgentTool>,
    private readonly hooks: AgentToolExecutionHooks = {},
  ) {}

  private async checkApprovalRequired(
    tool: AgentTool,
    call: AgentToolCall,
    args: Record<string, unknown>,
    context: AgentToolContext,
  ): Promise<boolean> {
    const def = tool.definition();
    if (def.approvalPolicy === "always") return true;
    if (this.hooks.approvedScope && !this.hooks.approvedScope(call,context)) return true;
    if (await def.requiresApproval?.(args, context)) return true;
    if (await this.hooks.requiresApproval?.(tool, call, context)) return true;
    if (this.hooks.defaultDenyWrites && def.readOnly !== true && def.approvalPolicy !== "session" && def.approvalPolicy !== "none") {
      return true;
    }
    return false;
  }

  private validateCallArguments(tool: AgentTool, rawArguments: unknown): Record<string, unknown> {
    const args = asArguments(rawArguments);
    const schemaError = validateAgainstJsonSchema(tool.definition().parameters, args);
    if (schemaError) {
      throw new AgentToolExecutionError("INVALID_ARGUMENTS", `工具 ${tool.definition().name} 参数校验失败：${schemaError}`);
    }
    return args;
  }

  async execute(call: AgentToolCall, context: AgentToolContext): Promise<AgentToolResult> {
    const tool = this.tools.get(call.name);
    if (!tool) throw new AgentToolExecutionError("UNKNOWN_TOOL", `工具不存在：${call.name}`);
    const args = this.validateCallArguments(tool, call.arguments);
    if (await this.checkApprovalRequired(tool, call, args, context)) {
      throw new AgentToolExecutionError("APPROVAL_REQUIRED", "此工具调用需要用户审批");
    }
    await this.hooks.onStart?.(call, context);
    const timeoutMs = tool.definition().timeoutMs ?? this.hooks.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    const trace = {
      conversationId: context.conversationId,
      runVersion: context.runVersion,
      invocationId: context.invocationId,
      tool: call.name,
      timeoutMs,
    };
    const startedAt = performance.now();
    console.info("agent.tool.begin", trace);
    try {
      const result = normalizeResult(await executeWithTimeout(tool, context, args, timeoutMs));
      await this.hooks.onResult?.(call, result, context);
      console.info("agent.tool.end", { ...trace, ok: true, durationMs: Math.round(performance.now() - startedAt) });
      return result;
    } catch (error) {
      // A missing `end` line for a `begin` line is the only trace a stalled tool leaves behind.
      console.warn("agent.tool.end", {
        ...trace,
        ok: false,
        errorName: error instanceof Error ? error.name : "UnknownError",
        errorCode: error instanceof AgentToolExecutionError ? error.code : undefined,
        durationMs: Math.round(performance.now() - startedAt),
      });
      await this.hooks.onError?.(call, error, context);
      throw error;
    }
  }

  async executeBatch(calls: readonly AgentToolCall[], context: AgentToolContext): Promise<AgentToolResult[]> {
    if (calls.length === 0) throw new AgentToolExecutionError("EMPTY_BATCH", "工具调用批次不能为空");
    const tools = calls.map((call) => {
      const tool = this.tools.get(call.name);
      if (!tool) throw new AgentToolExecutionError("UNKNOWN_TOOL", `工具不存在：${call.name}`);
      return tool;
    });
    const validatedArgs = calls.map((call, index) => this.validateCallArguments(tools[index], call.arguments));
    const contexts = calls.map((call,index) => ({
      ...context,
      invocationId: call.invocationId ?? context.invocationId + ":" + index,
      idempotencyKey: context.idempotencyKey + ":" + (call.invocationId ?? index),
    }));
    const identities = new Set(contexts.map(item=>item.invocationId));
    if (identities.size !== calls.length) throw new AgentToolExecutionError("INVALID_ARGUMENTS","Duplicate invocation identity");
    for (const [index,call] of calls.entries()) {
      if (await this.checkApprovalRequired(tools[index],call,validatedArgs[index],contexts[index])) {
        throw new AgentToolExecutionError("APPROVAL_REQUIRED", "包含需要审批的工具调用，批次未执行");
      }
    }
    const parallel = tools.every(tool => {
      const def = tool.definition();
      return def.readOnly === true && !def.manifest?.risk?.billable;
    });
    const results: AgentToolResult[] = [];
    const width = parallel ? 6 : 1;
    for (let start=0; start<calls.length; start+=width) {
      context.signal.throwIfAborted();
      const part = await Promise.all(calls.slice(start,start+width).map((call,index) =>
        this.execute(call,contexts[start+index])));
      results.push(...part);
    }
    return results;
  }
}

async function executeWithTimeout(
  tool: AgentTool,
  context: AgentToolContext,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<AgentToolResult> {
  if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) {
    return tool.execute(context, args);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutController = new AbortController();
  const onParentAbort = () => timeoutController.abort(context.signal.reason);
  if (context.signal.aborted) {
    timeoutController.abort(context.signal.reason);
  } else {
    context.signal.addEventListener("abort", onParentAbort, { once: true });
  }
  // A progress deadline can move; the wall-clock deadline never does.
  const idle = tool.definition().idleTimeoutMs;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let active = true;
  let reportProgress: (() => void) | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    if (idle && idle > 0 && Number.isFinite(idle)) {
      reportProgress = () => {
        if (!active || timeoutController.signal.aborted) return;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          reject(new AgentToolExecutionError("TOOL_IDLE_TIMEOUT", `工具 ${tool.definition().name} 长时间没有新进展`, true));
          timeoutController.abort("tool_idle_timeout");
        }, idle);
      };
      reportProgress();
    }
    timer = setTimeout(() => {
      reject(new AgentToolExecutionError("TOOL_TIMEOUT", `工具 ${tool.definition().name} 执行超时`, true));
      timeoutController.abort("tool_timeout");
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      tool.execute({ ...context, reportProgress, signal: timeoutController.signal }, args),
      timeoutPromise,
    ]);
  } finally {
    active = false;
    clearTimeout(idleTimer);
    if (timer) clearTimeout(timer);
    context.signal.removeEventListener("abort", onParentAbort);
  }
}

function asArguments(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AgentToolExecutionError("INVALID_ARGUMENTS", "工具参数必须是 JSON 对象");
  }
  return value as Record<string, unknown>;
}

function normalizeResult(value: AgentToolResult): AgentToolResult {
  if (!value || typeof value !== "object" || typeof value.ok !== "boolean") {
    throw new AgentToolExecutionError("INVALID_RESULT", "工具返回了无效结果");
  }
  return value;
}
