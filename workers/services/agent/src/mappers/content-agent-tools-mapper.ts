import { AgentContentContractError, type AgentContentQueryResult, type AgentContentToolsPort, type AgentPostSummary } from "../interfaces/agent-content-tools-port.js";
import type { AgentEnvironment } from "../interfaces/agent-environment.js";

const PAGE_SIZE = 50;
const MAX_SCAN_PAGES = 10;
function normalizeBlogCategoryId(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new AgentContentContractError(400, "请先选择文章分类");
  return raw.trim();
}

function normalizeBlogCoverImage(raw: unknown): string | undefined {
  const value = text(raw);
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "https:" && parsed.searchParams.has("x-oss-signature")) {
      parsed.search = "";
      return parsed.toString().slice(0, 2000);
    }
  } catch {
    // Keep non-URL or relative paths within the length bound.
  }
  return value.length <= 2000 ? value : undefined;
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): string { return typeof value === "string" ? value.trim() : ""; }
function safeInt(value: unknown, fallback: number, max: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? Math.min(value, max) : fallback;
}
function statusCode(value: unknown): number | null {
  const status = text(value).toLowerCase();
  return status === "draft" ? 0 : status === "published" || status === "publish" ? 1
    : status === "trashed" || status === "trash" || status === "deleted" ? -1 : null;
}
function postStatus(value: unknown): string {
  return value === 0 || value === "0" ? "draft" : value === 1 || value === "1" ? "published"
    : value === -1 || value === "-1" ? "trashed" : "unknown";
}
function dateValue(value: unknown): string { return typeof value === "string" ? value : ""; }
function postRecord(value: unknown) {
  const row = object(value) ?? {};
  const id = typeof row.id === "number" && Number.isSafeInteger(row.id) ? row.id : 0;
  const coverImage = text(row.coverImage);
  return {
    id, title: text(row.title), summary: text(row.summary), status: postStatus(row.status),
    date: dateValue(row.date), category: text(row.categoryName ?? row.category),
    coverImage: coverImage || null, hasCover: Boolean(coverImage),
    url: `/blog/${id}/`, juejinSynced: row.juejinSynced === true, csdnSynced: row.csdnSynced === true,
    wechatMpSynced: row.wechatMpSynced === true,
    tags: Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === "string") : [],
  };
}

function listEnvelope(value: unknown): { records: unknown[]; hasMore: boolean } {
  const root = object(value);
  const data = object(root?.data);
  if (root?.code !== 200 || !data || !Array.isArray(data.records)) throw new Error("Invalid Content list response");
  return { records: data.records, hasMore: data.hasMore === true };
}

function briefPosts(posts: ReturnType<typeof postRecord>[], total: number, prefix: string) {
  const lines = posts.map((post) => `- #${post.id} ${post.title || "未命名文章"}（${post.status}，${post.date || "日期未知"}；封面：${post.hasCover ? "已配置" : "未配置"}；CSDN ${post.csdnSynced ? "已同步" : "未同步"}，掘金 ${post.juejinSynced ? "已同步" : "未同步"}，公众号 ${post.wechatMpSynced ? "已同步" : "未同步"}）`);
  return { ok: true, total, posts, hint: lines.length ? `${prefix}：共 ${total} 篇。\n${lines.join("\n")}` : `${prefix}：没有找到文章。` };
}

function briefPlans(plans: Record<string, unknown>[], total: number) {
  const lines = plans.map((plan) => `- #${plan.id} ${plan.topic || "未命名计划"}（${plan.status || "未知状态"}，下次运行 ${plan.nextRunAt || "未安排"}）`);
  return { ok: true, total, plans, hint: lines.length ? `找到 ${total} 个定时发文计划。\n${lines.join("\n")}` : "当前没有符合条件的定时发文计划。" };
}

function briefReminders(reminders: Record<string, unknown>[], total: number) {
  const lines = reminders.map((item) => `- #${item.id} ${item.subject || "无主题"} → ${item.recipientEmail || "未知收件人"}（${item.status || "未知状态"}，${item.scheduledAt || "未安排"}）`);
  return { ok: true, total, reminders, hint: lines.length ? `找到 ${total} 个邮件提醒。\n${lines.join("\n")}` : "当前没有符合条件的邮件提醒。" };
}

/** Queries Content-owned rows through Gateway-compatible owner headers and authenticated HTTPS. */
export class ContentAgentToolsMapper implements AgentContentToolsPort {
  constructor(private readonly env: AgentEnvironment) {}

  async getBlogPost(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult> {
    const postId = safeInt(args.postId, 0, Number.MAX_SAFE_INTEGER);
    if (!postId) throw new AgentContentContractError(400, "文章 ID 无效");
    const query = new URLSearchParams({ edit: "v1" });
    for (const key of ["offset", "limit"] as const) {
      if (args[key] === undefined) continue;
      if (!Number.isSafeInteger(args[key]) || Number(args[key]) < (key === "offset" ? 0 : 2)
          || Number(args[key]) > (key === "offset" ? 2097152 : 4000)) throw new AgentContentContractError(400, "分段参数无效");
      query.set(key, String(args[key]));
    }
    if (args.locate !== undefined) {
      if (typeof args.locate !== "string" || !args.locate.trim() || args.locate.length > 120) throw new AgentContentContractError(400, "查找片段无效");
      query.set("locate", args.locate);
    }
    const response = await this.call(`/api/blog/posts/mine/${postId}?${query}`, userId, "GET", undefined, 10_000);
    const post = mutationData(response, "文章详情查询失败");
    const summaryRow = postRecord(post);
    if (!post.bodyVersion || post.id !== postId || typeof post.content !== "string" || post.content.length > 4000) {
      throw new AgentContentContractError(409, "内容服务未提供可编辑版本，禁止覆盖原文");
    }
    const content = post.content;
    const answer = `已读取文章 #${summaryRow.id}《${summaryRow.title || "未命名文章"}》（状态：${summaryRow.status}；本段 ${content.length} 字，全文 ${post.totalChars} 字；封面：${summaryRow.hasCover ? "已配置" : "未配置"}）。`;
    return {
      data: {
        ok: true,
        postId: summaryRow.id,
        draft: {
          ...summaryRow,
          categoryId: text(post.category), tags: post.tags,
          bodyVersion: post.bodyVersion, canRestore: post.canRestore,
          offset: post.offset, nextOffset: post.nextOffset, totalChars: post.totalChars, content,
        },
        posts: [summaryRow],
      },
      answer,
    };
  }

  async queryMediaAssets(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult> {
    const rawScope = text(args.scope).toLowerCase();
    const scope = rawScope === "all" || rawScope === "gif" || rawScope === "recent" ? rawScope : "agent_generated";
    const keyword = typeof args.keyword === "string" ? args.keyword.trim().slice(0, 120) : "";
    const limit = safeInt(args.limit, 12, 30);

    if (scope === "agent_generated") {
      const envelope = listEnvelope(await this.call("/api/blog/media/images/agent?page=1&size=60", userId, "GET", undefined, 10_000));
      const needle = keyword.toLowerCase();
      const matched = envelope.records
        .map((raw) => object(raw) ?? {})
        .filter((row) => {
          if (!needle) return true;
          const haystack = `${text(row.title)}\n${text(row.prompt)}`.toLowerCase();
          return haystack.includes(needle);
        })
        .slice(0, limit)
        .map((row) => {
          const assetId = typeof row.id === "number" && Number.isSafeInteger(row.id) ? row.id : 0;
          const permanentUrl = text(row.publicUrl) || text(row.url);
          const prompt = text(row.prompt);
          return {
            assetId,
            title: text(row.title) || `图片 #${assetId}`,
            ...(prompt ? { prompt: prompt.slice(0, 240) } : {}),
            url: permanentUrl,
            width: typeof row.width === "number" ? row.width : null,
            height: typeof row.height === "number" ? row.height : null,
            createdAt: text(row.createdAt),
          };
        })
        .filter((item) => item.assetId > 0 && Boolean(item.url));
      const lines = matched.map((item) =>
        `- assetId=${item.assetId}《${item.title}》${item.width && item.height ? `（${item.width}×${item.height}）` : ""}${item.prompt ? `｜画面：${item.prompt.slice(0, 90)}` : ""}｜url=${item.url}`);
      const answer = lines.length
        ? `找到 ${matched.length} 张历史生成图片素材：\n${lines.join("\n")}`
        : "没有找到符合条件的历史生成图片素材。";
      return { data: { ok: true, scope, total: matched.length, assets: matched }, answer };
    }

    const query = new URLSearchParams({ scope, page: "1", size: String(limit) });
    if (keyword) query.set("keyword", keyword);
    const envelope = listEnvelope(await this.call(`/api/blog/media/images?${query}`, userId, "GET", undefined, 10_000));
    const assets = envelope.records
      .map((raw) => object(raw) ?? {})
      .slice(0, limit)
      .map((row) => {
        const assetId = typeof row.id === "number" && Number.isSafeInteger(row.id) ? row.id : 0;
        const permanentUrl = text(row.publicUrl) || text(row.url);
        return {
          assetId,
          title: text(row.originalName) || `素材 #${assetId}`,
          url: permanentUrl,
          contentType: text(row.contentType),
          sourceType: text(row.sourceType),
          width: typeof row.width === "number" ? row.width : null,
          height: typeof row.height === "number" ? row.height : null,
          createdAt: text(row.createdAt),
        };
      })
      .filter((item) => item.assetId > 0 && Boolean(item.url));
    const lines = assets.map((item) =>
      `- assetId=${item.assetId}《${item.title}》（${item.contentType || "image"}）｜url=${item.url}`);
    const answer = lines.length
      ? `找到 ${assets.length} 张媒体图片素材：\n${lines.join("\n")}`
      : "没有找到符合条件的媒体图片素材。";
    return { data: { ok: true, scope, total: assets.length, assets }, answer };
  }
  async getPostSummary(userId: number, postId: number): Promise<AgentPostSummary | null> {
    if (!Number.isSafeInteger(postId) || postId < 1) return null;
    try {
      const root = object(await this.call(`/api/blog/posts/mine/${postId}`, userId));
      const data = object(root?.data) ?? root;
      const title = text(data?.title);
      if (!title) return null;
      return {
        id: postId,
        title,
        status: postStatus(data?.status),
        hasCover: Boolean(text(data?.coverImage)),
      };
    } catch {
      return null;
    }
  }

  async categories(userId: number) {
    const data = object(await this.call("/api/blog/categories", userId))?.data;
    if (!Array.isArray(data)) throw new AgentContentContractError(503, "分类暂不可用");
    return data.map(({ id, name }) => ({ id: String(id), name: String(name) }));
  }

  async queryPosts(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult> {
    const status = statusCode(args.status);
    const search = typeof args.search === "string" ? args.search.trim().slice(0, 300) : "";
    const juejinSynced = typeof args.juejinSynced === "boolean" ? args.juejinSynced : null;
    const csdnSynced = typeof args.csdnSynced === "boolean" ? args.csdnSynced : null;
    const wechatMpSynced = typeof args.wechatMpSynced === "boolean" ? args.wechatMpSynced : null;
    const limit = safeInt(args.limit, 0, 50) || null;
    const page = safeInt(args.page, 1, 100_000);
    const size = safeInt(args.size, 10, 50);
    const statuses = status === null ? [0, 1, -1] : [status];
    const gathered: ReturnType<typeof postRecord>[] = [];
    let truncated = false;
    for (const currentStatus of statuses) {
      for (let currentPage = 1; currentPage <= MAX_SCAN_PAGES; currentPage += 1) {
        const query = new URLSearchParams({ page: String(currentPage), size: String(PAGE_SIZE), status: String(currentStatus) });
        if (search) query.set("search", search);
        const envelope = listEnvelope(await this.call(`/api/blog/posts/mine?${query}`, userId));
        gathered.push(...envelope.records.map(postRecord));
        if (!envelope.hasMore) break;
        if (currentPage === MAX_SCAN_PAGES) truncated = true;
      }
    }
    gathered.sort((left, right) => right.date.localeCompare(left.date) || right.id - left.id);
    const filtered = gathered.filter((post) => (juejinSynced === null || post.juejinSynced === juejinSynced)
      && (csdnSynced === null || post.csdnSynced === csdnSynced)
      && (wechatMpSynced === null || post.wechatMpSynced === wechatMpSynced));
    let selected: ReturnType<typeof postRecord>[];
    let total: number;
    if (limit !== null) {
      selected = filtered.slice(0, limit); total = selected.length;
    } else {
      total = filtered.length;
      selected = filtered.slice((page - 1) * size, page * size);
    }
    const data = briefPosts(selected, total, "文章查询完成");
    if (truncated) data.hint += "（查询最多扫描 1500 篇，结果可能不完整。）";
    return { data, answer: data.hint };
  }

  async queryPlans(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult> {
    const status = text(args.status).toUpperCase();
    const plans: Record<string, unknown>[] = [];
    let truncated = false;
    for (let page = 1; page <= MAX_SCAN_PAGES; page += 1) {
      const result = object(await this.call(`/api/blog-plans?page=${page}&size=${PAGE_SIZE}`, userId));
      const data = object(result?.data);
      if (result?.code !== 200 || !data || !Array.isArray(data.records)) throw new Error("Invalid plan response");
      plans.push(...data.records.map((value) => object(value) ?? {}));
      if (data.hasMore !== true) break;
      if (page === MAX_SCAN_PAGES) truncated = true;
    }
    const selected = plans.filter((plan) => !status || status === "ALL" || text(plan.status).toUpperCase() === status).slice(0, 100);
    const data = briefPlans(selected, selected.length);
    if (truncated) data.hint += "（查询最多扫描 500 篇，结果可能不完整。）";
    return { data, answer: data.hint };
  }

  async queryPlanSeries(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult> {
    const seriesId = safeInt(args.seriesId, 0, Number.MAX_SAFE_INTEGER);
    const result = object(await this.call(seriesId ? `/api/blog-plan-series/${seriesId}` : "/api/blog-plan-series", userId));
    if (result?.code !== 200) throw new AgentContentContractError(503, "系列发文计划查询失败");
    const rows = seriesId ? [object(result.data)].filter((row): row is Record<string, unknown> => Boolean(row))
      : Array.isArray(result.data) ? result.data.map((row) => object(row)).filter((row): row is Record<string, unknown> => Boolean(row)) : null;
    if (!rows) throw new AgentContentContractError(503, "系列发文计划响应无效");
    const status = text(args.status).toUpperCase();
    const selected = rows.filter((row) => !status || status === "ALL" || text(row.status).toUpperCase() === status);
    const summaries = selected.map((row) => {
      const topics = Array.isArray(row.topics) ? row.topics.filter((topic): topic is string => typeof topic === "string") : [];
      const items = Array.isArray(row.items) ? row.items.map((item) => object(item)).filter((item): item is Record<string, unknown> => Boolean(item)) : [];
      const head = `系列 #${row.id}《${text(row.title) || text(row.topic)}》：${text(row.status)}，${topics.length} 天，${text(row.startDate)} 开始。`;
      const topicLines = topics.map((topic, index) => `  第 ${index + 1} 天：${topic}`);
      const progress = items.length ? `已建立 ${items.length} 个每日计划。` : "尚未启用，没有建立每日计划。";
      return [head, ...topicLines, progress].join("\n");
    });
    const answer = summaries.length ? `找到 ${summaries.length} 个系列发文计划。\n${summaries.join("\n\n")}` : "当前没有符合条件的系列发文计划。";
    return { data: { ok: true, total: selected.length, series: selected }, answer };
  }

  async queryEmailReminders(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult> {
    const query = new URLSearchParams({ page: "1", size: "20" });
    if (typeof args.status === "string" && args.status.trim()) query.set("status", args.status.trim().toUpperCase());
    if (typeof args.search === "string" && args.search.trim()) query.set("search", args.search.trim().slice(0, 120));
    const reminders: Record<string, unknown>[] = [];
    let truncated = false;
    for (let page = 1; page <= MAX_SCAN_PAGES; page += 1) {
      query.set("page", String(page));
      const result = object(await this.call(`/api/email-reminders?${query}`, userId));
      const data = object(result?.data);
      if (result?.code !== 200 || !data || !Array.isArray(data.records)) throw new Error("Invalid reminder response");
      reminders.push(...data.records.map((value) => object(value) ?? {}));
      if (data.hasMore !== true) break;
      if (page === MAX_SCAN_PAGES) truncated = true;
    }
    const selected = reminders.slice(0, 100);
    const data = briefReminders(selected, selected.length);
    if (truncated) data.hint += "（查询最多扫描 200 条，结果可能不完整。）";
    return { data, answer: data.hint };
  }

  async queryUnsyncedPosts(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult> {
    const rawPlatform = text(args.platform).toLowerCase();
    const platform = rawPlatform === "csdn" ? "csdn" : rawPlatform === "wechat_mp" ? "wechat_mp" : "juejin";
    const syncKey = platform === "csdn" ? "csdnSynced" : platform === "wechat_mp" ? "wechatMpSynced" : "juejinSynced";
    const platformLabel = platform === "csdn" ? "CSDN" : platform === "wechat_mp" ? "微信公众号草稿箱" : "掘金";
    const delegated = await this.queryPosts(userId, {
      status: args.status, search: args.search, [syncKey]: false,
      limit: 50,
    });
    const data: Record<string, unknown> = { ...delegated.data, platform };
    const posts = Array.isArray(data.posts) ? data.posts as ReturnType<typeof postRecord>[] : [];
    const lines = posts.map((post) => `- #${post.id} ${post.title || "未命名文章"}（${post.status}，${post.date || "日期未知"}）`);
    const answer = lines.length ? `${platformLabel}未同步文章共 ${posts.length} 篇。\n${lines.join("\n")}`
      : `当前没有未同步到${platformLabel}的文章。`;
    return { data, answer };
  }

  async queryPlatformConnections(userId: number): Promise<AgentContentQueryResult> {
    const result = object(await this.call("/internal/agent/platform-connections", userId));
    const data = object(result?.data);
    if (result?.code !== 200 || !data) {
      throw new AgentContentContractError(503, "查询发布平台连接状态失败");
    }
    const statusLabel = (raw: unknown): string => {
      const value = text(raw).toUpperCase();
      if (value === "AUTHORIZED") return "已连接（有效）";
      if (value === "EXPIRED") return "授权已过期（需重新配置）";
      return "未连接";
    };
    const csdn = object(data.csdn) ?? {};
    const juejin = object(data.juejin) ?? {};
    const wechat = object(data.wechat_mp) ?? {};
    const wechatType = wechat.accountType === "verified" ? "认证号" : "个人订阅号";
    const wechatAction = wechat.publishAction === "freepublish" ? "草稿后直发（freepublish）" : "同步至草稿箱（需在订阅号助手确认发表）";
    const wechatMode = wechat.integrationMode === "publish_and_reply"
      ? (wechat.aiReplyEnabled === true ? "内容同步 + AI 粉丝私信智能回复" : "内容同步 + 消息自动回复")
      : "仅内容同步（保留微信底部菜单）";
    const wechatLine = wechat.configured === true || text(wechat.status).toUpperCase() === "AUTHORIZED"
      ? `- 微信公众号：${statusLabel(wechat.status)}${text(wechat.accountNickname) ? `（${text(wechat.accountNickname)}）` : ""}｜${wechatType}｜默认动作：${wechatAction}｜模式：${wechatMode}`
      : `- 微信公众号：${statusLabel(wechat.status)}`;
    const lines = [
      `- CSDN：${statusLabel(csdn.status)}${text(csdn.nickname) ? `（${text(csdn.nickname)}）` : ""}`,
      `- 掘金：${statusLabel(juejin.status)}${text(juejin.nickname) ? `（${text(juejin.nickname)}）` : ""}`,
      wechatLine,
    ];
    const answer = `当前云端发布平台连接状态：\n${lines.join("\n")}\n\n另外，知乎（zhihu）、小红书（xiaohongshu）、抖音（douyin）、今日头条（toutiao）、百家号（baijiahao）、微博（weibo）、哔哩哔哩（bilibili）、博客园（cnblogs）、51CTO（51cto）、简书（jianshu）、SegmentFault（segmentfault）、开源中国（oschina）、腾讯云开发者社区（tencent_dev）、阿里云开发者社区（aliyun_dev）共 14 个平台采用浏览器扩展本地直发（登录态仅保存在用户本地浏览器，不上传云端）。\n\n如需向上述任意平台发文，可先调用 create_blog_draft 保存站内草稿，再调用 publish_post 经用户审批后完成云端同步或浏览器扩展本地投递。`;
    return { data: { ok: true, ...data }, answer };
  }

  async createBlogDraft(userId: number, args: Record<string, unknown>, requestId: string): Promise<AgentContentQueryResult> {
    const title = text(args.title).slice(0, 300); const content = text(args.content);
    if (!title || !content) throw new AgentContentContractError(400, "博客草稿需要标题和正文；当前只有文件名，无法保存草稿");
    const rawTags = Array.isArray(args.tags)
      ? args.tags
        .filter((tag): tag is string => typeof tag === "string")
        .map((tag) => tag.trim().slice(0, 100))
        .filter(Boolean)
        .slice(0, 8)
      : undefined;
    const response = await this.call("/api/blog/posts", userId, "POST", {
      title,
      content,
      summary: text(args.summary).slice(0, 2000) || undefined,
      categoryId: normalizeBlogCategoryId(args.categoryId),
      tags: rawTags?.length ? rawTags : undefined,
      coverImage: normalizeBlogCoverImage(args.coverImage),
      publish: false,
    }, 15_000, requestId);
    const post = mutationData(response, "博客草稿保存失败");
    return { data: { ok: true, draft: post, postId: post.id, status: "draft" }, answer: `博客草稿已保存：${post.title || title}（文章 #${post.id}）。` };
  }

  async updateBlogDraft(userId: number, args: Record<string, unknown>, requestId?: string): Promise<AgentContentQueryResult> {
    const postId = safeInt(args.postId, 0, Number.MAX_SAFE_INTEGER);
    if (!postId) throw new AgentContentContractError(400, "文章 ID 无效");
    const payload: Record<string, unknown> = {};
    if (typeof args.title === "string" && args.title.trim()) {
      payload.title = args.title.trim().slice(0, 300);
    }
    if (typeof args.summary === "string") {
      payload.summary = args.summary.trim().slice(0, 2000);
    }
    if (args.content !== undefined) throw new AgentContentContractError(400, "禁止直接覆盖全文");
    if (args.bodyVersion !== undefined) {
      payload.bodyEdit = { version: 1, bodyVersion: args.bodyVersion,
        before: args.before, after: args.after, restorePrevious: args.restorePrevious };
    }
    if (args.categoryId !== undefined) {
      payload.categoryId = normalizeBlogCategoryId(args.categoryId);
    }
    if (Array.isArray(args.tags)) {
      payload.tags = args.tags
        .filter((tag): tag is string => typeof tag === "string")
        .map((tag) => tag.trim().slice(0, 100))
        .filter(Boolean)
        .slice(0, 8);
    }
    if (args.coverImage !== undefined) {
      payload.coverImage = normalizeBlogCoverImage(args.coverImage) ?? "";
    }
    if (Object.keys(payload).length === 0) {
      throw new AgentContentContractError(400, "更新博客草稿时至少提供一个修改字段");
    }
    const response = await this.call(`/api/blog/posts/${postId}`, userId, "PUT", payload, 15_000, requestId);
    const post = mutationData(response, "博客草稿更新失败");
    if (post.id !== postId || (payload.bodyEdit && post.bodyEditApplied !== 1)) {
      throw new AgentContentContractError(503, "未收到正文编辑回执，请核实当前文章");
    }
    return {
      data: { ok: true, draft: postRecord(post), postId: post.id, status: postStatus(post.status) },
      answer: `博客草稿已原地更新：${text(post.title) || text(args.title)}（文章 #${post.id}）。`,
    };
  }

  async createPlan(userId: number, args: Record<string, unknown>, requestId: string): Promise<AgentContentQueryResult> {
    const triggerTimes = Array.isArray(args.triggerTimes)
      ? args.triggerTimes.filter((value): value is string => typeof value === "string").slice(0, 5)
      : [];
    const triggerTime = text(args.triggerTime);
    const result = await this.call("/api/blog-plans", userId, "POST", {
      clientRequestId: requestId,
      topic: text(args.topic),
      topics: Array.isArray(args.topics) ? args.topics : [],
      triggerTimes: triggerTimes.length ? triggerTimes : [triggerTime || "09:00"],
      timezone: text(args.timezone) || "Asia/Shanghai",
      audience: text(args.audience),
      tone: text(args.tone),
      syncCsdn: typeof args.syncCsdn === "boolean" ? args.syncCsdn : false,
      syncJuejin: typeof args.syncJuejin === "boolean" ? args.syncJuejin : false,
      syncWechatMp: typeof args.syncWechatMp === "boolean" ? args.syncWechatMp : false,
      autoPublish: true,
    });
    const data = mutationData(result, "Content plan creation failed");
    return { data: { ok: true, plan: data }, answer: `定时发文计划已创建：${text(data.topic) || text(args.topic)}。` };
  }

  async createPlanSeries(userId: number, args: Record<string, unknown>, requestId: string): Promise<AgentContentQueryResult> {
    const payload: Record<string, unknown> = { clientRequestId: requestId };
    for (const key of ["title", "topic", "days", "topics", "startDate", "triggerTime", "timezone",
      "audience", "tone", "platforms", "publishMode", "aiOption"] as const) {
      if (Object.hasOwn(args, key)) payload[key] = args[key];
    }
    const result = mutationData(await this.call("/api/blog-plan-series", userId, "POST", payload), "系列草案创建失败");
    const topics = Array.isArray(result.topics) ? result.topics.filter((topic): topic is string => typeof topic === "string") : [];
    const lines = topics.map((topic, index) => `${index + 1}. ${topic}`);
    const answer = `已保存系列草案 #${result.id}《${text(result.title) || text(result.topic)}》，共 ${topics.length} 天。\n${lines.join("\n")}\n\n请检查每日主题；明确确认后，我再启用计划。`;
    return { data: { ok: true, series: result }, answer };
  }

  async updatePlanSeries(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult> {
    const id = safeInt(args.seriesId, 0, Number.MAX_SAFE_INTEGER);
    if (!id) throw new AgentContentContractError(400, "系列计划 ID 无效");
    const payload: Record<string, unknown> = {};
    for (const key of ["title", "topic", "days", "topics", "startDate", "triggerTime", "timezone",
      "audience", "tone", "platforms", "publishMode", "aiOption"] as const) {
      if (Object.hasOwn(args, key)) payload[key] = args[key];
    }
    const result = mutationData(await this.call(`/api/blog-plan-series/${id}`, userId, "PATCH", payload), "系列草案更新失败");
    const topics = Array.isArray(result.topics) ? result.topics.filter((topic): topic is string => typeof topic === "string") : [];
    return { data: { ok: true, series: result }, answer: `系列草案 #${id} 已更新。\n${topics.map((topic, index) => `${index + 1}. ${topic}`).join("\n")}` };
  }

  async activatePlanSeries(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult> {
    const id = safeInt(args.seriesId, 0, Number.MAX_SAFE_INTEGER);
    if (!id) throw new AgentContentContractError(400, "系列计划 ID 无效");
    const result = mutationData(await this.call(`/api/blog-plan-series/${id}/activate`, userId, "POST"), "系列计划启用失败");
    const items = Array.isArray(result.items) ? result.items : [];
    return { data: { ok: true, series: result }, answer: `系列计划《${text(result.title) || text(result.topic)}》已启用，已安排 ${items.length} 天的文章计划。` };
  }

  async retryPlanSeries(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult> {
    const id = safeInt(args.seriesId, 0, Number.MAX_SAFE_INTEGER);
    if (!id) throw new AgentContentContractError(400, "系列计划 ID 无效");
    const result = mutationData(await this.call(`/api/blog-plan-series/${id}/status`, userId, "PATCH", {
      action: "RETRY_FAILED",
    }), "系列失败计划重试失败");
    return { data: { ok: true, series: result }, answer: `系列《${text(result.title) || text(result.topic)}》的失败每日计划已重排，当前状态：${text(result.status)}。` };
  }

  async updatePlan(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult> {
    const id = safeInt(args.planId, 0, Number.MAX_SAFE_INTEGER);
    const action = text(args.action).toUpperCase();
    if (!id || !["PAUSED", "PAUSE", "RESUME", "CANCELLED", "CANCEL", "DELETE", "EDIT"].includes(action)) {
      throw new AgentContentContractError(400, "计划操作参数无效");
    }
    let response: unknown;
    let normalizedAction = action;
    if (action === "DELETE") {
      response = await this.call(`/api/blog-plans/${id}`, userId, "DELETE");
    } else if (["PAUSED", "PAUSE", "RESUME", "CANCELLED", "CANCEL"].includes(action)) {
      normalizedAction = action === "PAUSE" ? "PAUSED" : action === "CANCEL" ? "CANCELLED" : action;
      response = await this.call(`/api/blog-plans/${id}/status`, userId, "PATCH", { action: normalizedAction });
    } else {
      const patch: Record<string, unknown> = {};
      for (const key of ["topic", "topics", "triggerTime", "triggerTimes", "timezone", "audience", "tone"] as const) {
        if (Object.hasOwn(args, key)) patch[key] = args[key];
      }
      for (const key of ["syncCsdn", "syncJuejin", "syncWechatMp"] as const) {
        if (typeof args[key] === "boolean") patch[key] = args[key];
      }
      if (!Object.keys(patch).length) throw new AgentContentContractError(400, "编辑计划时至少提供一个新值");
      response = await this.call(`/api/blog-plans/${id}`, userId, "PATCH", patch);
    }
    const data = action === "DELETE" ? mutationData(response, "Content plan deletion failed", true)
      : mutationData(response, "Content plan update failed");
    const hint = action === "DELETE" ? "定时发文计划已删除。"
      : action === "EDIT" ? "定时发文计划已更新。"
        : `定时发文计划已${normalizedAction === "PAUSED" ? "暂停" : normalizedAction === "RESUME" ? "恢复" : "取消"}。`;
    return { data: { ok: true, planId: id, action: normalizedAction, ...(data ? { plan: data } : {}) }, answer: hint };
  }

  async sendEmail(userId: number, args: Record<string, unknown>, requestId: string): Promise<AgentContentQueryResult> {
    const payload: Record<string, unknown> = { clientRequestId: requestId };
    for (const key of ["recipientEmail", "subject", "message", "contentType"]) {
      if (Object.hasOwn(args, key)) payload[key] = args[key];
    }
    const result = await this.call("/internal/content-automation/mail/send", userId, "POST", payload, 30_000);
    const data = mutationData(result, "即时邮件发送结果无效")!;
    if (!Number.isSafeInteger(data.id) || data.clientRequestId !== requestId || data.deliveryMode !== "IMMEDIATE"
      || text(data.recipientEmail).toLowerCase() !== text(args.recipientEmail).toLowerCase()
      || text(data.subject) !== text(args.subject) || text(data.message) !== text(args.message)
      || !["PENDING", "SENDING", "SENT", "FAILED"].includes(text(data.status))) {
      throw new AgentContentContractError(503, "邮件服务返回的结果与本次请求不匹配");
    }
    const deliveryStatus = data.status === "SENT" ? "ACCEPTED"
      : data.status === "FAILED" ? "UNKNOWN" : data.status === "SENDING" ? "SENDING" : "QUEUED";
    const answer = deliveryStatus === "ACCEPTED"
      ? `本次邮件已由邮件服务接受，收件人 ${text(data.recipientEmail)}；尚未确认送达收件箱。`
      : deliveryStatus === "UNKNOWN" ? "本次邮件投递未能确认，系统已停止自动重发，请先核实收件情况。"
        : "本次邮件已提交，正在等待发送结果；尚未确认邮件服务接受或送达。";
    return { data: { ok: deliveryStatus !== "UNKNOWN", deliveryStatus, email: data,
      ...(deliveryStatus === "UNKNOWN" ? { error: answer } : {}) }, answer };
  }

  async createEmailReminder(userId: number, args: Record<string, unknown>, requestId: string): Promise<AgentContentQueryResult> {
    const payload: Record<string, unknown> = { clientRequestId: requestId };
    for (const key of [
      "recipientEmail", "subject", "message", "frequency", "scheduledAt", "sendTime", "timezone",
      "recurrenceDay", "intervalDays", "contentType", "templateId",
    ] as const) {
      if (Object.hasOwn(args, key)) payload[key] = args[key];
    }
    const result = await this.call("/api/email-reminders", userId, "POST", payload);
    const data = mutationData(result, "Content reminder creation failed");
    return { data: { ok: true, reminder: data }, answer: `定时邮件提醒已创建，将发送到 ${text(data.recipientEmail) || text(args.recipientEmail)}。` };
  }

  async updateEmailReminder(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult> {
    const id = safeInt(args.taskId, 0, Number.MAX_SAFE_INTEGER);
    const action = text(args.action).toUpperCase();
    if (!id || !["PAUSE", "PAUSED", "RESUME", "DELETE"].includes(action)) {
      throw new AgentContentContractError(400, "邮件提醒操作参数无效");
    }
    const response = action === "DELETE"
      ? await this.call(`/api/email-reminders/${id}`, userId, "DELETE")
      : await this.call(`/api/email-reminders/${id}/status`, userId, "PATCH", {
        status: action === "RESUME" ? "PENDING" : "PAUSED",
      });
    const data = action === "DELETE"
      ? mutationData(response, "Content reminder deletion failed", true)
      : mutationData(response, "Content reminder update failed");
    const normalizedAction = action === "PAUSE" ? "PAUSED" : action;
    const hint = action === "DELETE" ? "定时邮件提醒已删除。"
      : `定时邮件提醒已${normalizedAction === "RESUME" ? "恢复" : "暂停"}。`;
    return { data: { ok: true, taskId: id, action: normalizedAction, ...(data ? { reminder: data } : {}) }, answer: hint };
  }

  async queryHotTopics(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult> {
    const payload: Record<string, unknown> = { userId };
    for (const key of ["platform", "verdict", "topic", "niche", "limit"] as const) {
      if (args[key] !== undefined) payload[key] = args[key];
    }
    // Older calls folded the subject and audience into a single niche.
    const legacySubject = text(payload.niche).match(/^([^，,]{1,100}?)\s*相关话题(?:[，,]|$)/u);
    if (!text(payload.topic) && legacySubject) payload.topic = legacySubject[1].trim();
    // 查询可能顺带触发一轮受名额保护的榜单刷新，给足超时但仍有界。
    const root = object(await this.call("/internal/hot-topics/query", userId, "POST", payload, 20_000));
    if (!root || !Array.isArray(root.topics)) {
      throw new AgentContentContractError(503, "爆款选题服务返回了无效响应");
    }
    const topics = root.topics.filter((topic) => object(topic) !== null) as Record<string, unknown>[];
    const generatedAt = text(root.generatedAt);
    const lines = topics.map((topic) => {
      const score = object(topic.score);
      return `- [${text(topic.platformName)} #${topic.rank}] ${text(topic.title)}（${text(topic.verdictLabel)}｜${text(topic.lifecycleLabel)}｜评分 ${score?.total ?? "-"}）发法：${text(topic.angle)}`;
    });
    const answer = lines.length
      ? `今日爆款选题（评分仅为排序参考，不是爆款概率）：\n${lines.join("\n")}\n选一条告诉我，我可以按你的目标平台和形式指定生成草稿，发布前让你确认；也可以让我把某条存入选题库。`
      : payload.topic
        ? "本次热榜未找到符合主题的可用条目，不代表全网没有热点。请结合 search_web 近期来源判断，不能编造名次。"
        : "暂时没有可用的热榜选题（榜单可能尚未刷新或功能未启用）。不要编造热点，请稍后再试。";
    return {
      data: {
        ok: true,
        topics,
        generatedAt,
        ...(object(root.research) ? { research: root.research } : {}),
        ...(payload.topic ? { topic: payload.topic, hasBoardMatch: topics.length > 0 } : {}),
        note: "评分仅为排序参考，不是爆款概率",
        hint: answer,
      },
      answer,
    };
  }

  async saveHotTopic(userId: number, args: Record<string, unknown>): Promise<AgentContentQueryResult> {
    const root = object(await this.call(
      "/internal/hot-topics/save", userId, "POST", { userId, topic: args.topic }, 10_000,
    ));
    const topic = object(root?.topic);
    if (!root || root.saved !== true || !topic) {
      throw new AgentContentContractError(503, "爆款选题保存服务返回了无效响应");
    }
    const alreadySaved = root.alreadySaved === true;
    const answer = alreadySaved
      ? `这条选题已在你的选题库中：《${text(topic.title)}》。`
      : `已存入选题库：《${text(topic.title)}》。需要时告诉我，我可以按这条指定生成草稿，发布前让你确认。`;
    return {
      data: { ok: true, saved: true, alreadySaved, topic, hint: answer },
      answer,
    };
  }

  private async call(path: string, userId: number, method = "GET", body?: unknown, timeoutMs = 5_000, idempotencyKey?: string): Promise<unknown> {
    const base = this.env.CONTENT_AUTOMATION_SERVICE_URL?.trim();
    const token = this.env.CONTENT_AUTOMATION_SERVICE_TOKEN;
    if (!base || !token) throw new Error("Content query contract is not configured");
    let url: URL;
    try { url = new URL(path, base); } catch { throw new Error("Content query contract is not configured"); }
    if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
      throw new Error("Content query contract must use HTTPS");
    }
    const headers = new Headers({ "x-dinqor-service-token": token, "x-user-id": String(userId) });
    if (body !== undefined) headers.set("content-type", "application/json");
    if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);
    const request = new Request(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual", signal: AbortSignal.timeout(timeoutMs),
    });
    const response = this.env.CONTENT_AUTOMATION_SERVICE
      ? await this.env.CONTENT_AUTOMATION_SERVICE.fetch(request) : await fetch(request);
    let value: unknown;
    try { value = await response.json() as unknown; }
    catch { throw new AgentContentContractError(503, "内容服务返回了无效响应"); }
    const root = object(value);
    const status = typeof root?.code === "number" ? root.code : response.status;
    if (!response.ok || (status !== 200 && root?.code !== undefined)) {
      const normalizedStatus = status >= 400 && status <= 599 ? status : 503;
      const upstreamMessage = typeof root?.message === "string"
        ? root.message.trim().slice(0, 200)
        : typeof root?.error === "string"
          ? root.error.trim().slice(0, 200)
          : "";
      const safePath = path.split("?")[0] || path;
      console.warn("agent.content_tools.http_error", { path: safePath, method, status: normalizedStatus, message: upstreamMessage || "内容服务请求失败" });
      const detail = upstreamMessage ? `${normalizedStatus}：${upstreamMessage}` : `HTTP ${normalizedStatus}`;
      throw new AgentContentContractError(
        normalizedStatus,
        `内容服务请求失败（${method} ${safePath} -> ${detail}）`,
      );
    }
    return value;
  }
}

function mutationData(value: unknown, message: string): Record<string, unknown>;
function mutationData(value: unknown, message: string, allowNull: true): Record<string, unknown> | null;
function mutationData(value: unknown, message: string, allowNull = false): Record<string, unknown> | null {
  const root = object(value);
  if (root?.code !== 200) {
    const status = typeof root?.code === "number" ? root.code : 503;
    throw new AgentContentContractError(status >= 400 && status <= 599 ? status : 503, message);
  }
  const data = object(root.data);
  if (data) return data;
  if (allowNull && root.data === null) return null;
  throw new AgentContentContractError(503, message);
}
