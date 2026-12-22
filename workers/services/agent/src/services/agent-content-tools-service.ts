import { AgentContentContractError, type AgentContentQueryResult, type AgentContentToolsPort } from "../interfaces/agent-content-tools-port.js";

export class AgentContentToolsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;
const SIMPLE_EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const UPDATE_PLAN_ACTIONS = new Set(["PAUSE", "PAUSED", "RESUME", "CANCEL", "CANCELLED", "DELETE", "EDIT"]);
const UPDATE_REMINDER_ACTIONS = new Set(["PAUSE", "PAUSED", "RESUME", "DELETE"]);
const EMAIL_REMINDER_FREQUENCIES = new Set(["ONCE", "DAILY", "WEEKLY", "MONTHLY", "CUSTOM"]);

const MUTATION_FIELDS: Record<string, readonly string[]> = {
  sync_wechat_pictures: ["categoryId", "tags"],
  create_blog_draft: ["title", "summary", "content", "categoryId", "tags", "coverImage"],
  update_blog_draft: ["postId", "title", "summary", "bodyVersion", "before", "after", "restorePrevious", "categoryId", "tags", "coverImage"],
  schedule_plan: ["topic", "topics", "triggerTimes", "triggerTime", "timezone", "audience", "tone", "syncCsdn", "syncJuejin", "syncWechatMp"],
  update_plan: ["planId", "action", "topic", "topics", "triggerTimes", "triggerTime", "timezone", "audience", "tone", "syncCsdn", "syncJuejin", "syncWechatMp"],
  create_plan_series: ["title", "topic", "days", "topics", "startDate", "triggerTime", "timezone", "audience", "tone", "platforms", "publishMode", "aiOption"],
  update_plan_series: ["seriesId", "title", "topic", "days", "topics", "startDate", "triggerTime", "timezone", "audience", "tone", "platforms", "publishMode", "aiOption"],
  activate_plan_series: ["seriesId"],
  retry_plan_series: ["seriesId"],
  send_email: ["recipientEmail", "subject", "message", "contentType"],
  email_reminder: ["recipientEmail", "subject", "message", "frequency", "scheduledAt", "sendTime", "timezone", "recurrenceDay", "intervalDays", "contentType", "templateId"],
  update_email_reminder: ["taskId", "action"],
  save_hot_topic: ["topic"],
};

function safeUser(userId: number): void {
  if (!Number.isSafeInteger(userId) || userId < 1) throw new AgentContentToolsError(401, "未登录或登录已过期");
}

function argsObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

export class AgentContentToolsService {
  constructor(private readonly content: AgentContentToolsPort) {}

  categories(userId: number) { return this.content.categories(userId); }

  static validateMutationArguments(toolName: string, input: unknown): Record<string, unknown> {
    const args = argsObject(input);
    if (!MUTATION_FIELDS[toolName]) throw new AgentContentToolsError(400, "内容操作工具不存在");
    validateMutation(toolName, args);
    return args;
  }

  static needsApproval(toolName: string, input: unknown): boolean {
    if (toolName === "sync_wechat_pictures" || toolName === "schedule_plan" || toolName === "email_reminder" || toolName === "send_email") return true;
    const args = argsObject(input);
    const action = typeof args.action === "string" ? args.action.trim().toUpperCase() : "";
    return (toolName === "update_blog_draft" && args.restorePrevious === true)
      || toolName === "activate_plan_series" || toolName === "retry_plan_series"
      || (toolName === "update_plan" && (
        ["CANCEL", "CANCELLED", "DELETE", "RESUME"].includes(action)
        || (action === "EDIT" && (args.syncCsdn === true || args.syncJuejin === true || args.syncWechatMp === true))
      ))
      || (toolName === "update_email_reminder" && action === "DELETE");
  }

  async getPostSummary(userId: number, postId: number) {
    safeUser(userId);
    if (!this.content.getPostSummary) return null;
    try {
      return await this.content.getPostSummary(userId, postId);
    } catch {
      return null;
    }
  }

  async execute(userId: number, toolName: string, input: unknown, actionId = ""): Promise<AgentContentQueryResult> {
    return this.executeMutationOrQuery(userId, toolName, input, actionId, false);
  }

  async executeApprovedMutation(
    userId: number,
    toolName: string,
    input: unknown,
    invocationId: string,
  ): Promise<AgentContentQueryResult> {
    return this.executeMutationOrQuery(userId, toolName, input, invocationId, true);
  }

  private async executeMutationOrQuery(
    userId: number,
    toolName: string,
    input: unknown,
    invocationId: string,
    approved: boolean,
  ): Promise<AgentContentQueryResult> {
    safeUser(userId);
    const args = argsObject(input);
    try {
      switch (toolName) {
        case "query_posts": return await this.content.queryPosts(userId, args);
        case "get_blog_post": {
          if (!this.content.getBlogPost) throw new AgentContentToolsError(503, "文章正文查询服务尚未配置");
          return await this.content.getBlogPost(userId, args);
        }
        case "query_media_assets": {
          if (!this.content.queryMediaAssets) throw new AgentContentToolsError(503, "媒体素材查询服务尚未配置");
          return await this.content.queryMediaAssets(userId, args);
        }
        case "query_plans": return await this.content.queryPlans(userId, args);
        case "query_plan_series": return await this.content.queryPlanSeries(userId, args);
        case "query_email_reminders": return await this.content.queryEmailReminders(userId, args);
        case "query_unsynced_posts": return await this.content.queryUnsyncedPosts(userId, args);
        case "query_hot_topics": {
          if (!this.content.queryHotTopics) {
            throw new AgentContentToolsError(503, "爆款选题查询服务尚未配置");
          }
          return await this.content.queryHotTopics(userId, args);
        }
        case "save_hot_topic": {
          if (!this.content.saveHotTopic) {
            throw new AgentContentToolsError(503, "爆款选题保存服务尚未配置");
          }
          AgentContentToolsService.validateMutationArguments(toolName, args);
          return await this.content.saveHotTopic(userId, args);
        }
        case "query_platform_connections": {
          if (!this.content.queryPlatformConnections) {
            throw new AgentContentToolsError(503, "平台连接状态查询服务尚未配置");
          }
          return await this.content.queryPlatformConnections(userId);
        }
        case "create_blog_draft": {
          AgentContentToolsService.validateMutationArguments(toolName, args);
          if (!invocationId) throw new AgentContentToolsError(400, "草稿请求缺少幂等标识");
          return await this.content.createBlogDraft(userId, args, invocationId);
        }
        case "update_blog_draft": {
          if (!this.content.updateBlogDraft) throw new AgentContentToolsError(503, "文章更新服务尚未配置");
          AgentContentToolsService.validateMutationArguments(toolName, args);
          if (args.restorePrevious === true && !approved) throw new AgentContentToolsError(409, "恢复上一版正文需要用户审批");
          return await this.content.updateBlogDraft(userId, args, invocationId);
        }
        case "schedule_plan":
        case "email_reminder":
        case "send_email":
        case "update_plan":
        case "create_plan_series":
        case "update_plan_series":
        case "activate_plan_series":
        case "retry_plan_series":
        case "update_email_reminder": {
          if (AgentContentToolsService.needsApproval(toolName, args) && !approved) {
            throw new AgentContentToolsError(409, "此内容操作需要用户审批");
          }
          AgentContentToolsService.validateMutationArguments(toolName, args);
          if (toolName === "schedule_plan") {
            if (!invocationId) throw new AgentContentToolsError(400, "计划请求缺少幂等标识");
            return await this.content.createPlan(userId, args, invocationId);
          }
          if (toolName === "create_plan_series") {
            if (!invocationId) throw new AgentContentToolsError(400, "系列计划请求缺少幂等标识");
            return await this.content.createPlanSeries(userId, args, invocationId);
          }
          if (toolName === "update_plan_series") return await this.content.updatePlanSeries(userId, args);
          if (toolName === "activate_plan_series") return await this.content.activatePlanSeries(userId, args);
          if (toolName === "retry_plan_series") return await this.content.retryPlanSeries(userId, args);
          if (toolName === "send_email") {
            if (!invocationId) throw new AgentContentToolsError(400, "即时邮件请求缺少幂等标识");
            return await this.content.sendEmail(userId, args, invocationId);
          }
          if (toolName === "email_reminder") {
            if (!invocationId) throw new AgentContentToolsError(400, "邮件提醒请求缺少幂等标识");
            return await this.content.createEmailReminder(userId, args, invocationId);
          }
          if (toolName === "update_plan") return await this.content.updatePlan(userId, args);
          return await this.content.updateEmailReminder(userId, args);
        }
        default: throw new AgentContentToolsError(400, "内容查询工具不存在");
      }
    } catch (error) {
      if (error instanceof AgentContentToolsError) throw error;
      if (error instanceof AgentContentContractError) throw new AgentContentToolsError(error.status, error.message);
      throw new AgentContentToolsError(503, "内容查询服务暂不可用");
    }
  }
}

function validateTriggerTimes(args: Record<string, unknown>): void {
  if (args.triggerTime !== undefined && (typeof args.triggerTime !== "string" || !HH_MM.test(args.triggerTime))) {
    throw new AgentContentToolsError(400, "计划触发时间格式无效，应为 HH:MM（00:00–23:59）");
  }
  if (args.triggerTimes !== undefined && (!Array.isArray(args.triggerTimes)
    || args.triggerTimes.length < 1 || args.triggerTimes.length > 5
    || args.triggerTimes.some((item) => typeof item !== "string" || !HH_MM.test(item)))) {
    throw new AgentContentToolsError(400, "计划触发时间列表无效，最多 5 个 HH:MM 时间点");
  }
}

function validateMutation(toolName: string, args: Record<string, unknown>): void {
  if (toolName === "update_blog_draft" && args.content !== undefined) {
    throw new AgentContentToolsError(400, "请提交唯一的原文片段 before 和替换文本 after，不能整篇覆盖");
  }
  const allowed = MUTATION_FIELDS[toolName];
  if (!allowed || Object.keys(args).some((key) => !allowed.includes(key))) {
    throw new AgentContentToolsError(400, "内容操作参数包含不支持的字段");
  }
  if (toolName === "save_hot_topic") {
    const topic = args.topic;
    if (!topic || typeof topic !== "object" || Array.isArray(topic)
      || typeof (topic as Record<string, unknown>).title !== "string"
      || !(topic as Record<string, unknown>).title
      || typeof (topic as Record<string, unknown>).platform !== "string") {
      throw new AgentContentToolsError(400, "保存选题需要 query_hot_topics 返回的完整 topic 对象");
    }
  }
  if (toolName === "sync_wechat_pictures") {
    if (typeof args.categoryId !== "string" || !args.categoryId.trim()
      || (args.tags !== undefined && (!Array.isArray(args.tags) || args.tags.length > 8
        || args.tags.some(t => typeof t !== "string" || t.length > 100)))) {
      throw new AgentContentToolsError(400, "请选择贴图分类并检查标签");
    }
  }
  if (toolName === "create_blog_draft" && (typeof args.title !== "string" || !args.title.trim()
    || typeof args.content !== "string" || !args.content.trim())) {
    throw new AgentContentToolsError(400, "博客草稿需要真实的标题和正文；不能只使用文件名或占位提示");
  }
  if (toolName === "update_blog_draft") {
    if (!Number.isSafeInteger(args.postId) || (args.postId as number) < 1) {
      throw new AgentContentToolsError(400, "更新草稿需要有效的文章 ID（postId）");
    }
    const patchKeys = ["title", "summary", "before", "restorePrevious", "categoryId", "tags", "coverImage"] as const;
    if (!patchKeys.some((key) => args[key] !== undefined)) {
      throw new AgentContentToolsError(400, "更新草稿时至少需要提供一个修改字段");
    }
    if (args.title !== undefined && (typeof args.title !== "string" || !args.title.trim() || args.title.trim().length > 300)) {
      throw new AgentContentToolsError(400, "文章标题不能为空且不超过 300 个字符");
    }
    if ([args.bodyVersion, args.before, args.after, args.restorePrevious].some(value => value !== undefined)) {
      if (typeof args.bodyVersion !== "string" || !/^[a-f0-9-]{32,36}$/i.test(args.bodyVersion)) {
        throw new AgentContentToolsError(400, "请先用 get_blog_post 获取正文版本和原文片段");
      }
      if (args.restorePrevious === true) {
        if (Object.keys(args).some(k => !["bodyVersion", "postId", "restorePrevious"].includes(k))) {
          throw new AgentContentToolsError(400, "恢复正文不能同时修改其他字段");
        }
      } else if (args.restorePrevious !== undefined || typeof args.before !== "string" || !args.before.trim()
          || args.before.length > 4000 || typeof args.after !== "string" || args.after.length > 12000 || args.before === args.after) {
        throw new AgentContentToolsError(400, "请提交唯一的原文片段 before 和替换文本 after，不能整篇覆盖");
      }
    }
  }
  if (toolName === "schedule_plan" && (typeof args.topic !== "string" || !args.topic.trim() || args.topic.length > 120)) {
    throw new AgentContentToolsError(400, "文章主题不能为空且不能超过 120 个字符");
  }
  if (["schedule_plan", "update_plan", "create_plan_series", "update_plan_series"].includes(toolName)) {
    validateTriggerTimes(args);
  }
  if (["email_reminder", "send_email"].includes(toolName) && ["recipientEmail", "subject", "message"].some((key) =>
    typeof args[key] !== "string" || !(args[key] as string).trim())) {
    throw new AgentContentToolsError(400, "邮件缺少收件邮箱、主题或正文");
  }
  if (["send_email", "email_reminder"].includes(toolName) && (
    typeof args.recipientEmail !== "string" || args.recipientEmail.length > 254
    || !SIMPLE_EMAIL.test(args.recipientEmail.trim())
    || typeof args.subject !== "string" || args.subject.length > 200 || /[\r\n]/.test(args.subject)
    || typeof args.message !== "string" || args.message.length > 10_000
    || (args.contentType !== undefined && !["PLAIN", "HTML"].includes(String(args.contentType))))) {
    throw new AgentContentToolsError(400, toolName === "send_email" ? "即时邮件参数无效" : "邮件提醒参数无效");
  }
  if (toolName === "email_reminder") {
    if (args.frequency !== undefined && (typeof args.frequency !== "string"
      || !EMAIL_REMINDER_FREQUENCIES.has(args.frequency.trim().toUpperCase()))) {
      throw new AgentContentToolsError(400, "邮件提醒发送频率无效");
    }
    if (args.sendTime !== undefined && (typeof args.sendTime !== "string" || !HH_MM.test(args.sendTime))) {
      throw new AgentContentToolsError(400, "邮件提醒发送时间格式无效，应为 HH:MM");
    }
  }
  if (toolName === "update_plan" && (!Number.isSafeInteger(args.planId) || (args.planId as number) < 1
    || typeof args.action !== "string" || !UPDATE_PLAN_ACTIONS.has(args.action.trim().toUpperCase()))) {
    throw new AgentContentToolsError(400, "计划操作参数无效");
  }
  if (toolName === "create_plan_series" && (typeof args.topic !== "string" || !args.topic.trim()
    || typeof args.days !== "number" || !Number.isSafeInteger(args.days) || args.days < 1 || args.days > 30
    || (args.startDate !== undefined && (typeof args.startDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(args.startDate))))) {
    throw new AgentContentToolsError(400, "系列草案需要主题和 1-30 天；开始日期应为 YYYY-MM-DD");
  }
  if (["update_plan_series", "activate_plan_series", "retry_plan_series"].includes(toolName)
    && (!Number.isSafeInteger(args.seriesId) || (args.seriesId as number) < 1)) {
    throw new AgentContentToolsError(400, "系列计划 ID 无效");
  }
  if (["create_plan_series", "update_plan_series"].includes(toolName)
    && args.topics !== undefined && (!Array.isArray(args.topics) || args.topics.length < 1 || args.topics.length > 30
      || args.topics.some((topic) => typeof topic !== "string" || !topic.trim() || topic.length > 500))) {
    throw new AgentContentToolsError(400, "每日主题需要是 1-30 个非空主题");
  }
  if (toolName === "update_email_reminder" && (!Number.isSafeInteger(args.taskId) || (args.taskId as number) < 1
    || typeof args.action !== "string" || !UPDATE_REMINDER_ACTIONS.has(args.action.trim().toUpperCase()))) {
    throw new AgentContentToolsError(400, "邮件提醒操作参数无效");
  }
}
