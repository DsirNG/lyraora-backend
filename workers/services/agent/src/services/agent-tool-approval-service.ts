import type { GalleryStore } from "./agent-gallery.js";
import type { WechatPictureMapper } from "../mappers/wechat-picture-mapper.js";
import type { AgentPublicationPlatform, AgentPublicationPort } from "../interfaces/agent-publication-port.js";
import type {
  AgentApprovalRecord,
  AgentToolApprovalRepository,
} from "../interfaces/agent-tool-approval-repository.js";
import type { AgentTurnRepository } from "../interfaces/agent-run-repository.js";
import type { AgentRunDispatcher } from "../agent-run-dispatcher.js";
import { AgentPublicationError } from "../mappers/content-agent-publication-mapper.js";
import type { AgentMcpToolDefinition, AgentMcpToolPort } from "../interfaces/agent-mcp-tool-port.js";
import { AgentContentToolsError, AgentContentToolsService } from "./agent-content-tools-service.js";
import { AgentToolExecutionPipeline, type AgentTool } from "./agent-tool-runtime.js";
import { AgentWeatherError, AgentWeatherService } from "./agent-weather-service.js";
import {
  ALL_PUBLISH_PLATFORMS,
  LOCAL_PUBLISH_PLATFORMS,
} from "./agent-tool-definitions.js";

export class AgentApprovalError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "AgentApprovalError";
  }
}

export type PublishPostPlatform = (typeof ALL_PUBLISH_PLATFORMS)[number];
type LocalPublishPlatform = (typeof LOCAL_PUBLISH_PLATFORMS)[number];
const ALL_PLATFORM_SET = new Set<string>(ALL_PUBLISH_PLATFORMS);
const LOCAL_PLATFORM_SET = new Set<string>(LOCAL_PUBLISH_PLATFORMS);

const PLATFORM_DISPLAY_LABELS: Record<PublishPostPlatform, string> = {
  csdn: "csdn",
  juejin: "juejin",
  wechat_mp: "微信公众号草稿箱",
  zhihu: "知乎",
  xiaohongshu: "小红书",
  douyin: "抖音",
  toutiao: "今日头条",
  baijiahao: "百家号",
  weibo: "微博",
  bilibili: "哔哩哔哩",
  cnblogs: "博客园",
  "51cto": "51CTO",
  jianshu: "简书",
  segmentfault: "SegmentFault",
  oschina: "开源中国",
  tencent_dev: "腾讯云开发者社区",
  aliyun_dev: "阿里云开发者社区",
};

function isLocalPublishPlatform(platform: PublishPostPlatform): platform is LocalPublishPlatform {
  return LOCAL_PLATFORM_SET.has(platform);
}

export interface PublishPostArguments {
  postId: number;
  platform: PublishPostPlatform;
  /** WeChat only: update the previously synced draft in place. */
  force?: true;
}

export interface LocalPublishClientResult {
  ok: boolean;
  deliveryMode?: string | null;
  url?: string | null;
  errorMessage?: string | null;
}

function parseSummary(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function publicApproval(record: AgentApprovalRecord) {
  return {
    id: record.id,
    userId: record.userId,
    conversationId: record.conversationId,
    runVersion: record.runVersion,
    invocationId: record.invocationId,
    toolName: record.toolName,
    requestFingerprint: record.requestFingerprint,
    summary: parseSummary(record.summaryJson),
    status: record.status,
    decisionReason: record.decisionReason,
    decidedAt: record.decidedAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    invocationStatus: record.invocationStatus,
  };
}

export interface ApprovedPublishScope {
  postId: number;
  platform: AgentPublicationPlatform;
  force?: boolean;
}

export interface ApprovedTurnContinuationInput {
  userId: number;
  conversationId: number;
  runVersion: number;
  toolName: string;
  invocationId: string;
  result: unknown;
  defaultAnswer: string;
  approvedScope?: ApprovedPublishScope;
  retryApprovedPublish?: (force?: boolean) => Promise<Record<string, unknown>>;
}

export type ApprovedTurnContinuationRunner = (input: ApprovedTurnContinuationInput) => Promise<boolean>;

/** Tools whose approved execution needs nothing beyond what is already stored in D1. */
const CONTENT_MUTATION_TOOLS = new Set([
  "sync_wechat_pictures", "schedule_plan", "email_reminder", "send_email", "update_plan", "update_email_reminder",
  "activate_plan_series", "retry_plan_series", "update_blog_draft",
]);

/** The article title captured when the approval was requested, used in the completion answer. */
function postTitleFromSummary(summaryJson: string): string {
  const summary = parseSummary(summaryJson);
  return summary && typeof summary === "object" && !Array.isArray(summary)
    && typeof (summary as { postTitle?: unknown }).postTitle === "string"
    ? (summary as { postTitle: string }).postTitle.trim()
    : "";
}

/** Coordinates owner approvals and Content-owned, idempotent publication attempts. */
export class AgentToolApprovalService {
  private continuationRunner?: ApprovedTurnContinuationRunner;

  constructor(
    private readonly repository: AgentToolApprovalRepository,
    private readonly turns: AgentTurnRepository,
    private readonly publication: AgentPublicationPort,
    private readonly mcp?: AgentMcpToolPort,
    private readonly contentTools?: AgentContentToolsService,
    private readonly weather?: AgentWeatherService,
    private readonly runs?: AgentRunDispatcher,
    private readonly pictures?: { store: Pick<GalleryStore, "latestPicture">; platform: Pick<WechatPictureMapper, "target" | "draft"> },
  ) {}

  setContinuationRunner(runner: ApprovedTurnContinuationRunner): void {
    this.continuationRunner = runner;
  }

  private async finishOrContinueApprovedTurn(input: ApprovedTurnContinuationInput): Promise<void> {
    if (this.continuationRunner) {
      try {
        if (await this.continuationRunner(input)) return;
      } catch (error) {
        console.warn("agent.approval.continuation_fallback", {
          conversationId: input.conversationId,
          runVersion: input.runVersion,
          toolName: input.toolName,
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
      }
    }
    await this.turns.finishTurn(input.userId, input.conversationId, input.runVersion, input.defaultAnswer);
  }

  /** Auto-executes a cloud publish_post call without pausing for manual approval when user approvalMode allows it. */
  async executePublishPostDirect(
    userId: number,
    value: unknown,
  ): Promise<{ data: unknown; answer: string }> {
    const args = this.validatePublishPost(value);
    if (isLocalPublishPlatform(args.platform)) {
      throw new AgentApprovalError(400, "本地浏览器扩展发布必须由用户在浏览器中确认");
    }
    const postSummary = await this.contentTools?.getPostSummary?.(userId, args.postId).catch(() => null) ?? null;
    const savedPostTitle = postSummary?.title?.trim() || "";
    const platform = args.platform as AgentPublicationPlatform;
    let reusedExisting = false;
    let publicationResult = args.force ? null : await this.publication.findSucceeded(userId, args.postId, platform);
    if (publicationResult) {
      reusedExisting = true;
    } else {
      publicationResult = args.force
        ? await this.publication.sync(userId, args.postId, platform, { force: true })
        : await this.publication.sync(userId, args.postId, platform);
    }
    const result = publicationResult as {
      platform: string; externalId: string; url: string | null;
      coverSource?: "post_cover" | "inline_image" | "fallback"; draftAction?: "updated" | "created";
      inlineImageCount?: number; inlineImageUploadedCount?: number;
    };
    const completedResult = {
      ok: true,
      ...result,
      postId: args.postId,
      ...(savedPostTitle ? { title: savedPostTitle } : {}),
    };
    const platformLabel = PLATFORM_DISPLAY_LABELS[args.platform] ?? result.platform;
    const answer = args.force
      ? `已用站内最新内容和封面更新 ${platformLabel}的草稿。${result.url ?? ""}`.trim()
      : reusedExisting
        ? `该文章此前已同步到 ${platformLabel}，本次未重复推送${result.url ? `（${result.url}）` : `，平台文章 ID：${result.externalId}`}。`
        : result.url
          ? `文章已同步到 ${platformLabel}。${result.url}`
          : `文章已同步到 ${platformLabel}，平台文章 ID：${result.externalId}。`;
    return { data: completedResult, answer };
  }

  /** Auto-executes a remote MCP tool call without pausing for manual approval when user approvalMode allows it. */
  async executeRemoteToolDirect(
    userId: number,
    tool: AgentMcpToolDefinition,
    value: unknown,
  ): Promise<{ data: unknown; answer: string }> {
    if (!this.mcp || !tool.fullName.startsWith("mcp__") || tool.fullName.length > 64
      || !Number.isSafeInteger(tool.serverId) || tool.serverId < 1) {
      throw new AgentApprovalError(503, "远端 MCP 工具尚未配置");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new AgentApprovalError(400, "远端 MCP 工具参数必须是对象");
    }
    const argsJson = canonicalJson(value);
    if (argsJson.length > 32_000) throw new AgentApprovalError(400, "远端 MCP 工具参数过长");
    const result = await this.mcp.callApprovedTool(userId, tool.serverId, tool.toolName, JSON.parse(argsJson) as unknown);
    return {
      data: result,
      answer: `已自动执行 MCP 工具 ${tool.toolName}。`,
    };
  }

  async requestPublishPost(
    userId: number,
    conversationId: number,
    runVersion: number,
    value: unknown,
    invocationId: string = crypto.randomUUID(),
    leaseOwner?: string,
  ): Promise<{ approval: ReturnType<typeof publicApproval>; eventId: number }> {
    const args = this.validatePublishPost(value);
    const argumentsJson = canonicalJson(args);
    const requestFingerprint = await fingerprint("publish_post", argumentsJson);
    const platformLabel = PLATFORM_DISPLAY_LABELS[args.platform];
    const isLocal = isLocalPublishPlatform(args.platform);
    const postSummary = await this.contentTools?.getPostSummary?.(userId, args.postId).catch(() => null) ?? null;
    const postTitle = postSummary?.title?.trim() || "";
    const targetLabel = postTitle ? `《${postTitle}》（#${args.postId}）` : `文章 #${args.postId}`;
    const summaryJson = JSON.stringify({
      tool: "publish_post",
      ...(isLocal ? { deliveryTrack: "local_connector" } : {}),
      ...(postTitle ? { postTitle } : {}),
      reason: isLocal
        ? `通过当前浏览器扩展将${targetLabel}本地直发到 ${platformLabel}草稿箱（登录态仅保留在本地浏览器）`
        : args.force
          ? `用${targetLabel}的最新内容与封面更新已同步到 ${platformLabel}的草稿（原地覆盖；旧草稿已删除则新建）`
          : `将${targetLabel}同步到 ${platformLabel}，可能公开内容并触发平台操作`,
      args,
    });
    const created = await this.repository.createPendingApproval({
      leaseOwner,
      userId,
      conversationId,
      runVersion,
      invocationId,
      toolName: "publish_post",
      argumentsJson,
      requestFingerprint,
      summaryJson,
    });
    if (!created) throw new AgentApprovalError(409, "当前会话已变化，无法创建工具审批");
    return { approval: publicApproval(created.approval), eventId: created.eventId };
  }

  async requestRemoteTool(
    userId: number,
    conversationId: number,
    runVersion: number,
    tool: AgentMcpToolDefinition,
    value: unknown,
    invocationId: string = crypto.randomUUID(),
    leaseOwner?: string,
  ): Promise<{ approval: ReturnType<typeof publicApproval>; eventId: number }> {
    if (!this.mcp || !tool.fullName.startsWith("mcp__") || tool.fullName.length > 64
      || !Number.isSafeInteger(tool.serverId) || tool.serverId < 1) {
      throw new AgentApprovalError(503, "远端 MCP 工具尚未配置");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new AgentApprovalError(400, "远端 MCP 工具参数必须是对象");
    }
    const argsJson = canonicalJson(value);
    if (argsJson.length > 32_000) throw new AgentApprovalError(400, "远端 MCP 工具参数过长");
    const payload = { serverId: tool.serverId, remoteToolName: tool.toolName, arguments: JSON.parse(argsJson) as unknown };
    const argumentsJson = canonicalJson(payload);
    const requestFingerprint = await fingerprint(tool.fullName, argumentsJson);
    const summaryJson = JSON.stringify({
      tool: tool.fullName,
      reason: `调用第三方 MCP 服务器「${tool.serverName.slice(0, 120)}」的工具 ${tool.toolName.slice(0, 128)}。请求和结果会离开本平台，可能产生不可撤销的副作用。`,
      args: payload,
    });
    const created = await this.repository.createPendingApproval({
      leaseOwner,
      userId, conversationId, runVersion, invocationId,
      toolName: tool.fullName,
      argumentsJson,
      requestFingerprint,
      summaryJson,
    });
    if (!created) throw new AgentApprovalError(409, "当前会话已变化，无法创建工具审批");
    return { approval: publicApproval(created.approval), eventId: created.eventId };
  }

  async requestUserLocation(
    userId: number,
    conversationId: number,
    runVersion: number,
    value: unknown,
  ): Promise<{ approval: ReturnType<typeof publicApproval>; eventId: number }> {
    if (!this.weather) throw new AgentApprovalError(503, "天气查询服务尚未配置");
    const row = value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : {};
    const when = row.when === "today" || row.when === "tomorrow" ? row.when : "current";
    const timeZone = typeof row.timeZone === "string" && row.timeZone.length <= 80
      ? row.timeZone : "UTC";
    const responseLanguage = row.responseLanguage === "en" ? "en" : "zh";
    try { new Intl.DateTimeFormat("en", { timeZone }).format(new Date()); }
    catch { throw new AgentApprovalError(400, "天气查询时区无效"); }
    const args = { when, timeZone, responseLanguage };
    const argumentsJson = canonicalJson(args);
    const invocationId = crypto.randomUUID();
    const requestFingerprint = await fingerprint("get_user_location", argumentsJson);
    const summaryJson = JSON.stringify({
      tool: "get_user_location",
      reason: "允许浏览器获取一次当前位置，只用于本次天气查询。坐标会发给天气数据服务，不写入聊天记录或长期记忆。",
      args: { when },
    });
    const created = await this.repository.createPendingApproval({
      userId, conversationId, runVersion, invocationId,
      toolName: "get_user_location", argumentsJson, requestFingerprint, summaryJson,
    });
    if (!created) throw new AgentApprovalError(409, "当前会话已变化，无法创建定位授权请求");
    return { approval: publicApproval(created.approval), eventId: created.eventId };
  }

  private async readSeriesSnapshot(userId: number, seriesId: number): Promise<Record<string, unknown> | null> {
    if (!this.contentTools || !Number.isSafeInteger(seriesId) || seriesId < 1) return null;
    let queried: Awaited<ReturnType<AgentContentToolsService["execute"]>>;
    try {
      queried = await this.contentTools.execute(userId, "query_plan_series", { seriesId });
    } catch {
      return null;
    }
    const data = queried?.data && typeof queried.data === "object" ? queried.data as Record<string, unknown> : null;
    if (!data || !Array.isArray(data.series)) return null;
    const row = data.series.find((item) => item && typeof item === "object" && (item as Record<string, unknown>).id === seriesId)
      ?? data.series[0];
    if (!row || typeof row !== "object") {
      throw new AgentApprovalError(404, "系列发文草案不存在");
    }
    const s = row as Record<string, unknown>;
    return {
      seriesId,
      title: typeof s.title === "string" ? s.title : "",
      topic: typeof s.topic === "string" ? s.topic : "",
      days: typeof s.days === "number" ? s.days : null,
      topics: Array.isArray(s.topics) ? s.topics : [],
      startDate: typeof s.startDate === "string" ? s.startDate : "",
      triggerTime: typeof s.triggerTime === "string" ? s.triggerTime : "",
      timezone: typeof s.timezone === "string" ? s.timezone : "",
      platforms: Array.isArray(s.platforms) ? s.platforms : [],
      publishMode: typeof s.publishMode === "string" ? s.publishMode : "",
      aiOption: typeof s.aiOption === "string" ? s.aiOption : "",
    };
  }

  async requestContentMutation(
    userId: number,
    conversationId: number,
    runVersion: number,
    toolName: string,
    value: unknown,
    invocationId: string = crypto.randomUUID(),
    leaseOwner?: string,
  ): Promise<{ approval: ReturnType<typeof publicApproval>; eventId: number }> {
    if (!this.contentTools || !AgentContentToolsService.needsApproval(toolName, value)) {
      throw new AgentApprovalError(503, "内容操作审批服务尚未配置");
    }
    let args: Record<string, unknown>;
    try { args = AgentContentToolsService.validateMutationArguments(toolName, value); }
    catch (error) {
      if (error instanceof AgentContentToolsError) throw new AgentApprovalError(error.status, error.message);
      throw error;
    }
    if (toolName === "sync_wechat_pictures") {
      const preview = await this.pictures?.store.latestPicture(userId, conversationId);
      if (!this.pictures || !preview || preview.turn >= runVersion) throw new AgentApprovalError(409, "请先查看本集微信贴图预览，再确认同步");
      const { snapshot } = preview;
      const target = await this.pictures.platform.target(userId);
      args = { ...args, previewId: snapshot.id, title: snapshot.title, count: snapshot.items.length, ...target };
    }
    const isSeriesApproval = toolName === "activate_plan_series" || toolName === "retry_plan_series";
    const seriesSnapshot = isSeriesApproval ? await this.readSeriesSnapshot(userId, Number(args.seriesId)) : null;
    const seriesSnapshotHash = seriesSnapshot
      ? await fingerprint("plan_series_snapshot", canonicalJson(seriesSnapshot))
      : undefined;
    const persistedArgs = seriesSnapshotHash ? { ...args, seriesSnapshotHash } : args;
    const argumentsJson = canonicalJson(persistedArgs);
    if (argumentsJson.length > 32_000) throw new AgentApprovalError(400, "内容操作参数过长");
    const requestFingerprint = await fingerprint(toolName, argumentsJson);
    const planAction = typeof args.action === "string" ? args.action.trim().toUpperCase() : "";
    const reason = toolName === "sync_wechat_pictures"
      ? `将《${args.title}》的 ${args.count} 张原图和预览文案同步至公众号「${args.nickname}」草稿箱，不公开发表`
      : toolName === "schedule_plan" ? "创建自动发文计划，系统会按计划生成并发布内容"
      : toolName === "update_blog_draft" ? `将文章 #${args.postId} 的正文恢复为上一次局部编辑前的版本，不修改标题和其他信息`
      : toolName === "activate_plan_series" ? "启用系列发文计划，系统会按每日主题建立并执行全部计划"
      : toolName === "retry_plan_series" ? "重新安排系列中失败的每日计划；执行时可能自动发布文章"
      : toolName === "send_email" ? "立即向指定邮箱发送本次邮件，请核对收件人、主题和正文；服务接受不代表已送达收件箱"
      : toolName === "email_reminder" ? "创建定时邮件提醒，系统会在指定时间向收件人发送邮件"
      : toolName === "update_plan"
        ? planAction === "RESUME" ? "恢复定时发文计划，系统将继续自动生成并发布内容"
          : planAction === "EDIT" ? "修改定时发文计划并开启外部平台同步"
            : "取消或删除定时发文计划"
        : "删除定时邮件提醒，该操作不可恢复";
    const summaryPayload = seriesSnapshot
      ? { tool: toolName, reason, args, seriesSnapshot }
      : { tool: toolName, reason, args };
    const summaryJson = JSON.stringify(summaryPayload);
    const created = await this.repository.createPendingApproval({
      leaseOwner,
      userId, conversationId, runVersion, invocationId, toolName, argumentsJson, requestFingerprint, summaryJson,
    });
    if (!created) throw new AgentApprovalError(409, "当前会话已变化，无法创建工具审批");
    return { approval: publicApproval(created.approval), eventId: created.eventId };
  }

  async list(userId: number, conversationId: number): Promise<ReturnType<typeof publicApproval>[] | null> {
    const rows = await this.repository.listApprovals(userId, conversationId);
    return rows?.map(publicApproval) ?? null;
  }

  async decide(
    userId: number,
    conversationId: number,
    approvalId: number,
    approved: boolean,
    reason: string | null,
    location?: { latitude: number; longitude: number } | null,
    localPublishResult?: LocalPublishClientResult | null,
    scheduleBackground?: (work: Promise<unknown>) => void,
  ): Promise<ReturnType<typeof publicApproval>> {
    const decision = await this.repository.decideApproval(
      userId, conversationId, approvalId, approved, reason?.trim().slice(0, 500) || null,
    );
    if (decision.kind === "not_found") throw new AgentApprovalError(404, "审批请求不存在");
    if (decision.kind !== "decided" || !decision.approval || !decision.argumentsJson) {
      throw new AgentApprovalError(409, "审批请求或关联的执行状态已变化");
    }

    const runVersion = decision.approval.runVersion;
    const trace = { conversationId, runVersion, approvalId, tool: decision.approval.toolName };
    // Approved work that can resume from D1 alone goes to the queue, so a browser that
    // disconnects mid-execution can no longer cut it off. The claim below keeps exactly one
    // executor when the queue redelivers, and it is shared with the consumer.
    const runApproved = async (resume: () => Promise<ReturnType<typeof publicApproval>>) => {
      if (this.runs?.mode === "queue") {
        try {
          if (await this.runs.enqueue({ kind: "approval", userId, conversationId, approvalId })) {
            return publicApproval(decision.approval!);
          }
        } catch (error) {
          console.error("agent.approval.enqueue-failed", {
            ...trace,
            errorName: error instanceof Error ? error.name : "UnknownError",
            errorMessage: error instanceof Error ? error.message : String(error),
          });
          // The approval is already durable; run it here rather than lose it.
        }
      }
      if (this.repository.claimApprovedExecution
        && !await this.repository.claimApprovedExecution(userId, conversationId, approvalId)) {
        return publicApproval(decision.approval!);
      }
      if (!scheduleBackground) return resume();
      const startedAt = Date.now();
      console.info("agent.approval.continuation-start", trace);
      const backgroundWork = resume().then((result) => {
        console.info("agent.approval.continuation-end", { ...trace, ok: true, durationMs: Date.now() - startedAt });
        return result;
      }).catch(async (error) => {
        console.error("agent.approval.continuation-end", {
          ...trace, ok: false, durationMs: Date.now() - startedAt,
          errorName: error instanceof Error ? error.name : "UnknownError",
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        const message = error instanceof Error ? error.message : "操作执行失败，请稍后重试";
        try {
          await this.repository.failInvocation(
            userId, conversationId, runVersion, decision.approval!.invocationId, message, true,
          );
          await this.turns.finishTurn(userId, conversationId, runVersion, message);
        } catch { /* Avoid unhandled rejection in background execution. */ }
      });
      scheduleBackground(backgroundWork);
      return publicApproval(decision.approval!);
    };
    if (decision.approval.toolName.startsWith("mcp__")) {
      return approved
        ? runApproved(() => this.resumeApprovedBranch(userId, conversationId, approvalId, decision.approval!, decision.argumentsJson!))
        : this.decideRemoteTool(userId, conversationId, approvalId, false, runVersion,
          decision.approval, decision.argumentsJson!);
    }
    if (CONTENT_MUTATION_TOOLS.has(decision.approval.toolName)) {
      return approved
        ? runApproved(() => this.resumeApprovedBranch(userId, conversationId, approvalId, decision.approval!, decision.argumentsJson!))
        : this.decideContentMutation(userId, conversationId, approvalId, false, runVersion,
          decision.approval, decision.argumentsJson!);
    }
    if (decision.approval.toolName === "get_user_location") {
      return this.decideUserLocation(userId, conversationId, approvalId, approved, runVersion,
        decision.approval, decision.argumentsJson, location);
    }
    const args = this.validatePublishPost(JSON.parse(decision.argumentsJson) as unknown);
    const savedPostTitle = postTitleFromSummary(decision.approval.summaryJson);
    if (!approved) {
      await this.repository.failInvocation(
        userId, conversationId, runVersion, decision.approval.invocationId,
        "用户拒绝审批", false,
      );
      await this.turns.finishTurn(userId, conversationId, runVersion, "好的，已取消这次文章同步操作。");
      return this.latestApproval(userId, conversationId, approvalId, decision.approval);
    }

    if (isLocalPublishPlatform(args.platform)) {
      const platformLabel = PLATFORM_DISPLAY_LABELS[args.platform];
      if (localPublishResult?.ok) {
        const result = {
          postId: args.postId,
          ...(savedPostTitle ? { title: savedPostTitle } : {}),
          platform: args.platform,
          externalId: localPublishResult.deliveryMode?.trim() || "local_draft",
          url: localPublishResult.url ?? null,
          deliveryTrack: "local_connector",
        };
        await this.repository.completeInvocation(
          userId, conversationId, runVersion, decision.approval.invocationId, result,
        );
        const answer = result.url
          ? `文章已通过浏览器扩展投递到 ${platformLabel}草稿箱。${result.url}`
          : `文章已通过浏览器扩展投递到 ${platformLabel}草稿箱，请在对应创作后台检查并确认发表。`;
        await this.finishOrContinueApprovedTurn({
          userId, conversationId, runVersion, toolName: "publish_post",
          invocationId: decision.approval.invocationId, result, defaultAnswer: answer,
        });
      } else {
        const failure = localPublishResult?.errorMessage?.trim()
          || `浏览器扩展未能完成向 ${platformLabel} 的本地直发，请确认已安装扩展并登录目标平台后重试。`;
        await this.repository.failInvocation(
          userId, conversationId, runVersion, decision.approval.invocationId,
          failure, false,
        );
        await this.turns.finishTurn(userId, conversationId, runVersion, failure);
      }
      return this.latestApproval(userId, conversationId, approvalId, decision.approval);
    }

    return runApproved(() => this.executeApprovedPublish(
      userId, conversationId, approvalId, runVersion, decision.approval!, { postId: args.postId, platform: args.platform as AgentPublicationPlatform, force: args.force }, savedPostTitle,
    ));
  }

  /**
   * Runs one approved invocation from its durable record alone. Only branches whose inputs are
   * fully stored are accepted here, which is what makes queue execution safe.
   */
  private async resumeApprovedBranch(
    userId: number,
    conversationId: number,
    approvalId: number,
    approval: AgentApprovalRecord,
    argumentsJson: string,
  ): Promise<ReturnType<typeof publicApproval>> {
    const runVersion = approval.runVersion;
    if (approval.toolName.startsWith("mcp__")) {
      return this.decideRemoteTool(userId, conversationId, approvalId, true, runVersion, approval, argumentsJson);
    }
    if (CONTENT_MUTATION_TOOLS.has(approval.toolName)) {
      return this.decideContentMutation(userId, conversationId, approvalId, true, runVersion, approval, argumentsJson);
    }
    if (approval.toolName === "get_user_location") {
      throw new AgentApprovalError(409, "审批请求或关联的执行状态已变化");
    }
    const args = this.validatePublishPost(JSON.parse(argumentsJson) as unknown);
    if (isLocalPublishPlatform(args.platform)) {
      // The browser extension supplies the delivery receipt, so this one cannot resume here.
      throw new AgentApprovalError(409, "审批请求或关联的执行状态已变化");
    }
    return this.executeApprovedPublish(
      userId, conversationId, approvalId, runVersion, approval,
      { postId: args.postId, platform: args.platform as AgentPublicationPlatform, force: args.force },
      postTitleFromSummary(approval.summaryJson),
    );
  }

  /**
   * Resumes a decided approval in the queue consumer. The invocation lease keeps the queue's
   * at-least-once delivery from executing a publication or remote tool twice.
   */
  async executeApprovedDecision(userId: number, conversationId: number, approvalId: number, owner?: string): Promise<void> {
    const execution = await this.repository.findApprovedExecution?.(userId, conversationId, approvalId);
    if (!execution) return;
    if (this.repository.claimApprovedExecution
      && !await this.repository.claimApprovedExecution(userId, conversationId, approvalId, owner)) return;
    const { approval, argumentsJson } = execution;
    const trace = { conversationId, runVersion: approval.runVersion, approvalId, tool: approval.toolName };
    const startedAt = Date.now();
    console.info("agent.approval.continuation-start", trace);
    try {
      await this.resumeApprovedBranch(userId, conversationId, approvalId, approval, argumentsJson);
      console.info("agent.approval.continuation-end", { ...trace, ok: true, durationMs: Date.now() - startedAt });
    } catch (error) {
      console.error("agent.approval.continuation-end", {
        ...trace, ok: false, durationMs: Date.now() - startedAt,
        errorName: error instanceof Error ? error.name : "UnknownError",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      const message = error instanceof Error ? error.message : "操作执行失败，请稍后重试";
      // A business failure is terminal: retrying could publish or call the remote tool twice.
      await this.repository.failInvocation(
        userId, conversationId, approval.runVersion, approval.invocationId, message, true,
      ).catch(() => {});
      await this.turns.finishTurn(userId, conversationId, approval.runVersion, message).catch(() => {});
    }
  }

  async releaseApprovedExecution(userId: number, conversationId: number, approvalId: number, owner?: string): Promise<void> {
    await this.repository.releaseApprovedExecution?.(userId, conversationId, approvalId, owner);
  }

  private async executeApprovedPublish(
    userId: number,
    conversationId: number,
    approvalId: number,
    runVersion: number,
    approval: AgentApprovalRecord,
    args: { postId: number; platform: AgentPublicationPlatform; force?: boolean },
    savedPostTitle: string,
  ): Promise<ReturnType<typeof publicApproval>> {
    let publicationResult: unknown;
    let reusedExisting = false;
    let outcomeUnknown = false;
    let failureMessage = "文章同步失败，请稍后查看平台状态";
    try {
      publicationResult = args.force ? null : await this.publication.findSucceeded(userId, args.postId, args.platform);
      if (publicationResult) {
        reusedExisting = true;
      } else {
        publicationResult = args.force
          ? await this.publication.sync(userId, args.postId, args.platform, { force: true })
          : await this.publication.sync(userId, args.postId, args.platform);
      }
    } catch (error) {
      failureMessage = error instanceof Error ? error.message : failureMessage;
      outcomeUnknown = !(error instanceof AgentPublicationError)
        || (error.outcomeUnknown !== undefined
          ? error.outcomeUnknown
          : (error.status >= 500 || error.status === 409));
      if (outcomeUnknown && !args.force) {
        try {
          publicationResult = await this.publication.findSucceeded(userId, args.postId, args.platform);
          if (publicationResult) {
            reusedExisting = true;
            outcomeUnknown = false;
          }
        } catch {
          // Preserve UNKNOWN when the owning service cannot confirm a remote side effect.
        }
      }
    }

    if (publicationResult) {
      const result = publicationResult as {
        platform: string; externalId: string; url: string | null;
        coverSource?: "post_cover" | "inline_image" | "fallback"; draftAction?: "updated" | "created";
        inlineImageCount?: number; inlineImageUploadedCount?: number;
      };
      const completedResult = {
        ...result,
        postId: args.postId,
        ...(savedPostTitle ? { title: savedPostTitle } : {}),
      };
      await this.repository.completeInvocation(
        userId, conversationId, runVersion, approval.invocationId, completedResult,
      );
      const platformLabel = PLATFORM_DISPLAY_LABELS[result.platform as PublishPostPlatform] ?? result.platform;
      const inlineImageNote = typeof result.inlineImageCount === "number"
        && typeof result.inlineImageUploadedCount === "number"
        && result.inlineImageCount > 0
        ? (result.inlineImageUploadedCount >= result.inlineImageCount
          ? `正文 ${result.inlineImageUploadedCount} 张图片已全部上传至微信。`
          : `注意：正文共 ${result.inlineImageCount} 张图片，仅成功上传 ${result.inlineImageUploadedCount} 张至微信（其余 ${result.inlineImageCount - result.inlineImageUploadedCount} 张未同步），请核对草稿箱后再群发。`)
        : "";
      const receiptNote = reusedExisting || result.platform !== "wechat_mp" ? "" : [
        result.draftAction === "created" && args.force ? "原草稿已不存在（可能已被删除或发表），已新建一篇草稿。" : "",
        result.coverSource === "post_cover" ? "封面已使用文章配置的封面图。"
          : result.coverSource === "inline_image" ? "文章未配置可用封面，已使用正文第一张图片作为封面。"
            : result.coverSource === "fallback" ? "注意：封面图未能下载，本次使用了系统生成的纯色占位封面，请检查封面图地址或重新配置后再更新。"
              : "",
        inlineImageNote,
      ].join("");
      const baseAnswer = args.force
        ? `已用站内最新内容和封面更新 ${platformLabel}的草稿，请到公众号后台草稿箱查看效果。${result.url ?? ""}`.trim()
        : reusedExisting
        ? `该文章此前已同步到 ${platformLabel}，本次未重复推送${result.url ? `（${result.url}）` : `，平台文章 ID：${result.externalId}`}。`
          + (result.platform === "wechat_mp" ? "如需用最新内容或封面覆盖公众号草稿，直接让我“更新公众号草稿”即可。" : "")
        : result.url
          ? `文章已同步到 ${platformLabel}。${result.url}`
          : `文章已同步到 ${platformLabel}，平台文章 ID：${result.externalId}。`;
      const answer = receiptNote ? `${baseAnswer}\n\n${receiptNote}` : baseAnswer;
      await this.finishOrContinueApprovedTurn({
        userId, conversationId, runVersion, toolName: "publish_post",
        invocationId: approval.invocationId,
        result: receiptNote ? { ...result, receiptNote } : publicationResult,
        defaultAnswer: answer,
      });
    } else {
      let retryCount = 0;
      const finalMessage = outcomeUnknown
        ? "发布请求结果暂时无法确认，系统没有自动重试，避免重复发文。请先检查目标平台，再决定是否重新发起。"
        : failureMessage;
      await this.repository.failInvocation(
        userId, conversationId, runVersion, approval.invocationId,
        finalMessage, outcomeUnknown,
      );
      const continuation: ApprovedTurnContinuationInput = {
        userId,
        conversationId,
        runVersion,
        toolName: "publish_post",
        invocationId: approval.invocationId,
        result: {
          ok: false,
          postId: args.postId,
          ...(savedPostTitle ? { title: savedPostTitle } : {}),
          platform: args.platform,
          outcomeUnknown,
          error: finalMessage,
        },
        defaultAnswer: finalMessage,
        approvedScope: outcomeUnknown ? undefined : { postId: args.postId, platform: args.platform, force: args.force },
        retryApprovedPublish: outcomeUnknown ? undefined : async (retryForce?: boolean) => {
          if (Boolean(retryForce) !== Boolean(args.force) || retryCount >= 2) {
            throw new AgentApprovalError(409, "审批请求或关联的执行状态已变化");
          }
          const attempt = `${approval.invocationId}:retry:${++retryCount}`;
          const claimed = await this.turns.startToolInvocation({
            conversationId, runVersion, invocationId: attempt, parentInvocationId: approval.invocationId,
            toolName: "publish_post", argumentsJson: canonicalJson(args),
          });
          if (!claimed) throw new AgentApprovalError(409, "审批请求或关联的执行状态已变化");
          let settling = false;
          try {
            const retried = args.force
              ? await this.publication.sync(userId, args.postId, args.platform, { force: true })
              : await this.publication.sync(userId, args.postId, args.platform);
            const receipt = { ok: true, ...retried, postId: args.postId, ...(savedPostTitle ? { title: savedPostTitle } : {}) };
            settling = true;
            await this.repository.completeInvocation(userId, conversationId, runVersion, attempt, receipt);
            // A later synthesis failure must not resurrect the first, failed attempt.
            continuation.defaultAnswer = `文章已同步到 ${PLATFORM_DISPLAY_LABELS[args.platform]}。${retried.url ?? ""}`.trim();
            return receipt;
          } catch (error) {
            const unknown = settling || !(error instanceof AgentPublicationError)
              || (error.outcomeUnknown ?? (error.status >= 500 || error.status === 409));
            const message = unknown ? "发布请求结果暂时无法确认，系统没有自动重试，避免重复发文。请先检查目标平台，再决定是否重新发起。"
              : error instanceof Error ? error.message : failureMessage;
            continuation.defaultAnswer = message;
            await this.repository.failInvocation(userId, conversationId, runVersion, attempt, message, unknown);
            throw new AgentPublicationError(unknown ? 503 : 400, message, unknown);
          }
        },
      };
      await this.finishOrContinueApprovedTurn(continuation);
    }
    return this.latestApproval(userId, conversationId, approvalId, approval);
  }

  private async decideUserLocation(
    userId: number,
    conversationId: number,
    approvalId: number,
    approved: boolean,
    runVersion: number,
    approval: AgentApprovalRecord,
    argumentsJson: string,
    location?: { latitude: number; longitude: number } | null,
  ): Promise<ReturnType<typeof publicApproval>> {
    let args: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(argumentsJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
    } catch { /* A bad stored timezone falls back to a clear user-facing message below. */ }
    const english = args.responseLanguage === "en";
    const fallback = english
      ? "No problem. I will not use your location. Tell me a city and I can check its weather."
      : "好的，不使用定位。告诉我城市名称，我可以继续查询天气。";
    if (!approved) {
      await this.repository.failInvocation(userId, conversationId, runVersion, approval.invocationId,
        "用户拒绝定位授权", false);
      await this.turns.finishTurn(userId, conversationId, runVersion, fallback);
      return this.latestApproval(userId, conversationId, approvalId, approval);
    }
    if (!this.weather || !location
      || !Number.isFinite(location.latitude) || location.latitude < -90 || location.latitude > 90
      || !Number.isFinite(location.longitude) || location.longitude < -180 || location.longitude > 180) {
      const message = english
        ? "I could not get a valid location. Allow browser location access or tell me a city name."
        : "没有取得有效的定位结果。请允许浏览器定位，或直接告诉我城市名称。";
      await this.repository.failInvocation(userId, conversationId, runVersion, approval.invocationId, message, false);
      await this.turns.finishTurn(userId, conversationId, runVersion, message);
      return this.latestApproval(userId, conversationId, approvalId, approval);
    }
    let result: Awaited<ReturnType<AgentWeatherService["byCoordinates"]>>;
    try {
      result = await this.weather.byCoordinates(location.latitude, location.longitude, args.when,
        String(args.timeZone ?? "UTC"), args.responseLanguage === "en" ? "en" : "zh");
    } catch (error) {
      const message = english
        ? "The weather service is temporarily unavailable. Please try again later."
        : error instanceof AgentWeatherError ? error.message : "天气数据服务暂时不可用，请稍后重试";
      await this.repository.failInvocation(userId, conversationId, runVersion, approval.invocationId, message, false);
      await this.turns.finishTurn(userId, conversationId, runVersion, message);
      return this.latestApproval(userId, conversationId, approvalId, approval);
    }
    // The browser coordinates are intentionally omitted from the durable tool result.
    await this.repository.completeInvocation(userId, conversationId, runVersion, approval.invocationId, result);
    await this.turns.finishTurn(userId, conversationId, runVersion, result.answer);
    return this.latestApproval(userId, conversationId, approvalId, approval);
  }

  private async deliverPictures(userId: number, conversationId: number, runVersion: number, args: Record<string, unknown>) {
    const preview = await this.pictures?.store.latestPicture(userId, conversationId);
    if (!this.pictures || !preview || preview.turn >= runVersion || preview.snapshot.id !== args.previewId || typeof args.appId !== "string")
      throw new AgentContentToolsError(409, "贴图预览已变更，请重新确认");
    const {id, title, wechatCaption, items} = preview.snapshot;
    if (typeof wechatCaption !== "string" || !items.length || items.some(p => p.missing || !p.assetId))
      throw new AgentContentToolsError(409, "贴图原图不完整，请重新预览");
    const {externalId, localPostId, delivery} = await this.pictures.platform.draft({userId, appId:args.appId, previewId:id, title,
      categoryId:args.categoryId as string, tags:args.tags as string[] | undefined, caption:wechatCaption, assetIds:items.map(p => p.assetId!)});
    return {data:{ok:true, externalId, localPostId, platform:"wechat_mp", delivery, articleType:"newspic", previewId:id, title, count:items.length},
      answer: delivery === "published" ? `《${title}》本地文章 #${localPostId} 已登记发布链接，未重复投递。`
        : `《${title}》已保存为本地文章 #${localPostId}，已同步至公众号「${args.nickname}」草稿箱，共 ${items.length} 张图片，未公开发表。`};
  }

  private async decideContentMutation(
    userId: number,
    conversationId: number,
    approvalId: number,
    approved: boolean,
    runVersion: number,
    approval: AgentApprovalRecord,
    argumentsJson: string,
  ): Promise<ReturnType<typeof publicApproval>> {
    if (!approved) {
      await this.repository.failInvocation(userId, conversationId, runVersion, approval.invocationId,
        "用户拒绝审批", false);
      await this.turns.finishTurn(userId, conversationId, runVersion, "好的，已取消这次内容操作。");
      return this.latestApproval(userId, conversationId, approvalId, approval);
    }
    if (!this.contentTools) throw new AgentApprovalError(503, "内容操作审批服务尚未配置");
    let rawArgs: unknown;
    try { rawArgs = JSON.parse(argumentsJson) as unknown; }
    catch { throw new AgentApprovalError(409, "内容操作审批参数损坏"); }
    if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
      throw new AgentApprovalError(409, "内容操作审批参数损坏");
    }
    const { seriesSnapshotHash, ...args } = rawArgs as Record<string, unknown>;
    if (typeof seriesSnapshotHash === "string"
      && (approval.toolName === "activate_plan_series" || approval.toolName === "retry_plan_series")) {
      const currentSnapshot = await this.readSeriesSnapshot(userId, Number(args.seriesId));
      const currentHash = currentSnapshot
        ? await fingerprint("plan_series_snapshot", canonicalJson(currentSnapshot))
        : null;
      if (currentHash !== seriesSnapshotHash) {
        const mismatchMessage = "系列发文草案内容在审批期间已被修改，本次启用已中止，请核对最新内容后重新发起确认。";
        await this.repository.failInvocation(userId, conversationId, runVersion, approval.invocationId, mismatchMessage, false);
        await this.turns.finishTurn(userId, conversationId, runVersion, mismatchMessage);
        return this.latestApproval(userId, conversationId, approvalId, approval);
      }
    }
    let result: Awaited<ReturnType<AgentContentToolsService["executeApprovedMutation"]>> | null = null;
    let failure: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        if (approval.toolName === "sync_wechat_pictures") {
          result = await this.deliverPictures(userId, conversationId, runVersion, args);
          break;
        }
        const pipeline = new AgentToolExecutionPipeline(new Map([[approval.toolName, {
          definition: () => ({ name: approval.toolName, description: "已审批的内容操作", parameters: {}, readOnly: false }),
          execute: async (_context, input) => ({ ok: true, data: await this.contentTools!.executeApprovedMutation(
            userId, approval.toolName, input, approval.invocationId,
          ) }),
        } satisfies AgentTool]]));
        const executed = await pipeline.execute({ name: approval.toolName, arguments: args, invocationId: approval.invocationId }, {
          userId, conversationId, runVersion, invocationId: approval.invocationId,
          idempotencyKey: approval.invocationId, signal: new AbortController().signal,
        });
        result = executed.data as Awaited<ReturnType<AgentContentToolsService["executeApprovedMutation"]>>;
        failure = null;
        break;
      } catch (error) {
        failure = error;
        const idempotentCreate = approval.toolName === "schedule_plan" || approval.toolName === "email_reminder" || approval.toolName === "send_email"
          || approval.toolName === "activate_plan_series";
        if (attempt === 0 && idempotentCreate && error instanceof AgentContentToolsError && error.status >= 500) continue;
        break;
      }
    }
    if (result) {
      const outcome = approval.toolName === "send_email" && result.data.deliveryStatus === "UNKNOWN" ? "UNKNOWN" : "SUCCEEDED";
      await this.repository.completeInvocation(userId, conversationId, runVersion, approval.invocationId, result.data, outcome);
      if (outcome === "SUCCEEDED" && approval.toolName !== "sync_wechat_pictures") {
        await this.finishOrContinueApprovedTurn({
          userId, conversationId, runVersion, toolName: approval.toolName,
          invocationId: approval.invocationId, result: result.data, defaultAnswer: result.answer,
        });
      } else {
        await this.turns.finishTurn(userId, conversationId, runVersion, result.answer);
      }
    } else {
      const unknown = !(failure instanceof AgentContentToolsError) || failure.status >= 500;
      const message = unknown
        ? approval.toolName === "sync_wechat_pictures"
          ? "暂时无法确认微信贴图是否已保存，未重复投递。请先核对公众号草稿箱。"
          : approval.toolName === "send_email"
          ? "本次邮件请求的结果无法确认；系统没有重新投递，请先核实收件情况和邮件记录。"
          : approval.toolName === "update_blog_draft"
            ? "本次恢复正文的结果无法确认，系统没有重复执行。请先核实文章当前版本。"
            : "内容服务已收到请求但结果无法确认。系统没有重复执行非幂等操作；请检查计划或提醒状态后再决定下一步。"
        : failure instanceof Error ? failure.message : "内容操作未能完成";
      await this.repository.failInvocation(userId, conversationId, runVersion, approval.invocationId, message, unknown);
      await this.turns.finishTurn(userId, conversationId, runVersion, message);
    }
    return this.latestApproval(userId, conversationId, approvalId, approval);
  }

  private async decideRemoteTool(
    userId: number,
    conversationId: number,
    approvalId: number,
    approved: boolean,
    runVersion: number,
    approval: AgentApprovalRecord,
    argumentsJson: string,
  ): Promise<ReturnType<typeof publicApproval>> {
    if (!approved) {
      await this.repository.failInvocation(userId, conversationId, runVersion, approval.invocationId,
        "用户拒绝审批", false);
      await this.turns.finishTurn(userId, conversationId, runVersion, "好的，已取消这次第三方 MCP 工具调用。");
      return this.latestApproval(userId, conversationId, approvalId, approval);
    }
    let payload: unknown;
    try { payload = JSON.parse(argumentsJson) as unknown; }
    catch { throw new AgentApprovalError(409, "远端 MCP 审批参数损坏"); }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new AgentApprovalError(409, "远端 MCP 审批参数损坏");
    }
    const row = payload as Record<string, unknown>;
    if (!Number.isSafeInteger(row.serverId) || typeof row.serverId !== "number" || row.serverId < 1
      || typeof row.remoteToolName !== "string" || row.remoteToolName.length < 1 || row.remoteToolName.length > 128
      || !row.arguments || typeof row.arguments !== "object" || Array.isArray(row.arguments)
      || !this.mcp) throw new AgentApprovalError(409, "远端 MCP 审批参数损坏");
    let result: unknown;
    try {
      const pipeline = new AgentToolExecutionPipeline(new Map([[approval.toolName, {
        definition: () => ({ name: approval.toolName, description: "已审批的远端 MCP 工具", parameters: {}, readOnly: false }),
        execute: async () => ({ ok: true, data: await this.mcp!.callApprovedTool(userId, row.serverId as number, row.remoteToolName as string, row.arguments) }),
      } satisfies AgentTool]]));
      const executed = await pipeline.execute({ name: approval.toolName, arguments: row.arguments, invocationId: approval.invocationId }, {
        userId, conversationId, runVersion, invocationId: approval.invocationId,
        idempotencyKey: approval.invocationId, signal: new AbortController().signal,
      });
      result = executed.data;
    } catch {
      const message = "远端 MCP 请求已发送但结果无法确认；系统没有自动重试，请先检查第三方服务器状态。";
      await this.repository.failInvocation(userId, conversationId, runVersion, approval.invocationId, message, true);
      await this.turns.finishTurn(userId, conversationId, runVersion, message);
      return this.latestApproval(userId, conversationId, approvalId, approval);
    }
    await this.repository.completeInvocation(userId, conversationId, runVersion, approval.invocationId, result);
    let output = JSON.stringify(result ?? null);
    if (output.length > 8_000) output = `${output.slice(0, 8_000)}…（结果已截断）`;
    const answer = `第三方 MCP 工具已执行。以下内容是远端返回的数据：\n${output}`;
    await this.finishOrContinueApprovedTurn({
      userId, conversationId, runVersion, toolName: approval.toolName,
      invocationId: approval.invocationId, result, defaultAnswer: answer,
    });
    return this.latestApproval(userId, conversationId, approvalId, approval);
  }

  private async latestApproval(
    userId: number,
    conversationId: number,
    approvalId: number,
    fallback: AgentApprovalRecord,
  ): Promise<ReturnType<typeof publicApproval>> {
    const rows = await this.repository.listApprovals(userId, conversationId);
    return publicApproval(rows?.find((row) => row.id === approvalId) ?? fallback);
  }

  private validatePublishPost(value: unknown): PublishPostArguments {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new AgentApprovalError(400, "文章同步参数格式不正确");
    }
    const row = value as Record<string, unknown>;
    if (!Number.isSafeInteger(row.postId) || typeof row.postId !== "number" || row.postId < 1
      || typeof row.platform !== "string" || !ALL_PLATFORM_SET.has(row.platform)
      || (row.force !== undefined && typeof row.force !== "boolean")
      || Object.keys(row).some((key) => !["postId", "platform", "force"].includes(key))) {
      throw new AgentApprovalError(400, "文章同步仅支持有效文章 ID 和受支持的发布平台");
    }
    if (row.force === true && row.platform !== "wechat_mp") {
      // 这个工具不接受投放形态参数，所以只能保证公众号草稿的原地更新；
      // 掘金要原地更新必须明确按草稿同步，走博客同步接口而不是这里。
      throw new AgentApprovalError(400, "该同步工具只支持微信公众号原地更新；掘金请按草稿形态同步，CSDN 重复同步会新增一篇公开文章");
    }
    return {
      postId: row.postId,
      platform: row.platform as PublishPostPlatform,
      ...(row.force === true ? { force: true as const } : {}),
    };
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function fingerprint(toolName: string, argumentsJson: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${toolName}\n${argumentsJson}`),
  );
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}
