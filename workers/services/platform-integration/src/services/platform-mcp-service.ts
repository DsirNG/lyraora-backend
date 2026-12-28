import type { PublishingPlatform } from "../interfaces/platform-credential-repository.js";
import type {
  PlatformMcpBillingPort,
  PlatformMcpMailPort,
  PlatformMcpBlogPort,
  PlatformMcpMediaUploadPort,
  PlatformMcpPublicationPort,
  PlatformMcpWechatPicturePort,
  PlatformMcpWorkspacePort,
} from "../interfaces/platform-mcp-ports.js";
import { PictureSyncError, PlatformMcpPortError } from "../interfaces/platform-mcp-ports.js";
import { mcpServerFor, type McpServerKey } from "../interfaces/mcp-platform-catalog.js";
import type { PlatformCredentialService } from "./platform-credential-service.js";

export interface McpPrincipal {
  userId: number;
  clientId: string;
  scopes: string[];
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export class McpToolError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "McpToolError";
  }
}

export class PlatformMcpService {
  constructor(
    private readonly blog: PlatformMcpBlogPort,
    private readonly publication: PlatformMcpPublicationPort,
    private readonly billing: PlatformMcpBillingPort,
    private readonly credentials: PlatformCredentialService,
    private readonly enabled: Partial<Record<McpServerKey, boolean>>,
    private readonly workspace?: PlatformMcpWorkspacePort,
    private readonly wechatPictures?: PlatformMcpWechatPicturePort,
    private readonly mediaUpload?: PlatformMcpMediaUploadPort,
    private readonly mail?: PlatformMcpMailPort,
  ) {}

  isEnabled(path: string): boolean {
    const server = mcpServerFor(path);
    if (!server) return false;
    if (server.key === "unified") {
      return this.enabled.unified === true || (this.enabled.unified === undefined && this.enabled.blog === true);
    }
    return Boolean(this.enabled[server.key]);
  }

  tools(path: string): McpToolDefinition[] {
    const server = mcpServerFor(path);
    if (!server) return [];
    const workspaceTools: McpToolDefinition[] = [
      ...["completed", "failed"].map(event => ({
        name: "notify_task_" + event,
        description: "Call once when a task has " + event + " if the user requested email updates. Sends a plain-text summary only to their verified notification mailbox. Free (no point charge). Requires mail:notify. Omit secrets and reuse taskId on retries.",
        inputSchema: {
          ...schema({
            taskId: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,60}$", description: "Stable unique ID for this task execution" },
            title: { type: "string", minLength: 1, maxLength: 160 },
            summary: { type: "string", minLength: 1, maxLength: 10000 },
          }, ["taskId", "title", "summary"]),
          additionalProperties: false,
        },
      })),
      {
        name: "list_conversations",
        description: "Lists the authorized user's Lyraora Agent conversations (supports keyword search and filtering by projectId) so external agents can discover and continue prior work.",
        inputSchema: schema({
          page: { type: "integer", minimum: 1 },
          size: { type: "integer", minimum: 1, maximum: 50 },
          search: { type: "string" },
          projectId: { type: "integer", minimum: 1 },
        }),
      },
      {
        name: "get_conversation",
        description: "Reads messages, compaction handoff summary, and deliverables of one Lyraora Agent conversation by conversationId.",
        inputSchema: schema({
          conversationId: { type: "integer", minimum: 1 },
          limit: { type: "integer", minimum: 1, maximum: 80 },
          offset: { type: "integer", minimum: 0 },
          includeTraces: { type: "boolean" },
        }, ["conversationId"]),
      },
      {
        name: "list_projects",
        description: "Lists the authorized user's creative/series projects in Lyraora.",
        inputSchema: schema({
          page: { type: "integer", minimum: 1 },
        }),
      },
      {
        name: "create_project",
        description: "Creates a new project folder in Lyraora for organizing series episodes, knowledge documents, and related conversations.",
        inputSchema: schema({
          name: { type: "string" },
        }, ["name"]),
      },
      {
        name: "bind_conversation_project",
        description: "Assigns a conversation into a project folder (or unbinds it when projectId is null) to organize episode chats.",
        inputSchema: schema({
          conversationId: { type: "integer", minimum: 1 },
          projectId: { type: ["integer", "null"] },
        }, ["conversationId"]),
      },
      {
        name: "get_project_knowledge",
        description: "Returns a project's complete knowledge base overview: document directory (paths, latest versions, proposal/confirmed/locked states, excerpts), uploaded/sandbox files, and episode image galleries.",
        inputSchema: schema({
          projectId: { type: "integer", minimum: 1 },
        }, ["projectId"]),
      },
      {
        name: "read_project_document",
        description: "Reads the full Markdown content, version history, and referenced media assets of a project knowledge document (such as worldview settings, character sheets, or episode scripts).",
        inputSchema: schema({
          projectId: { type: "integer", minimum: 1 },
          path: { type: "string" },
          version: { type: "integer", minimum: 1 },
        }, ["projectId", "path"]),
      },
      {
        name: "save_project_document",
        description: "Creates (expectedVersion=0) or updates (expectedVersion=current version) a Markdown document or episode script in a project's knowledge base (e.g. 'episodes/ep01.md').",
        inputSchema: schema({
          projectId: { type: "integer", minimum: 1 },
          path: { type: "string" },
          expectedVersion: { type: "integer", minimum: 0 },
          content: { type: "string" },
          contentBase64: { type: "string", description: "UTF-8 Markdown content encoded as Base64." },
          state: { type: "string", enum: ["proposal", "confirmed"] },
          conversationId: { type: "integer", minimum: 1 },
        }, ["projectId", "path", "expectedVersion"]),
      },
      {
        name: "review_project_document",
        description: "Updates a project knowledge document version's state to proposal, confirmed, or locked to finalize an episode or setting.",
        inputSchema: schema({
          projectId: { type: "integer", minimum: 1 },
          path: { type: "string" },
          expectedVersion: { type: "integer", minimum: 1 },
          state: { type: "string", enum: ["proposal", "confirmed", "locked"] },
        }, ["projectId", "path", "expectedVersion", "state"]),
      },
      {
        name: "search_project_history",
        description: "Searches historical dialogue excerpts across all conversations bound to a project.",
        inputSchema: schema({
          projectId: { type: "integer", minimum: 1 },
          query: { type: "string" },
          conversationId: { type: "integer", minimum: 1 },
          limit: { type: "integer", minimum: 1, maximum: 15 },
        }, ["projectId"]),
      },
      {
        name: "get_media_asset",
        description: "Resolves one or more Lyraora media asset IDs (such as character reference sheets, concept boards, or generated gallery images) to signed image URLs and metadata. When a single assetId is passed, includeImage defaults to true and also returns the image inline as an MCP image block for direct visual inspection.",
        inputSchema: schema({
          assetId: { type: "integer", minimum: 1, description: "Single media assetId to inspect (returns signed URL and inline MCP image block by default)." },
          assetIds: {
            type: "array",
            items: { type: "integer", minimum: 1 },
            minItems: 1,
            maxItems: 12,
            description: "Batch of up to 12 media assetIds to resolve signed image URLs in one call.",
          },
          includeImage: {
            type: "boolean",
            description: "Whether to include MCP inline image blocks (defaults to true for single assetId, false for batch assetIds).",
          },
        }),
      },
      {
        name: "upload_media_asset",
        description: "Uploads an image (PNG/JPEG/WebP/GIF) created by an external agent into the authorized user's Lyraora media library and returns its assetId and URL, which can then be passed to sync_wechat_pictures_to_draft or referenced in project documents.",
        inputSchema: schema({
          imageBase64: { type: "string", description: "Raw Base64 image bytes or a data:image/...;base64,... URI (max 8MB raw image)." },
          imageUrl: { type: "string", description: "Public HTTPS image URL to fetch and import into Lyraora (max 10MB)." },
          contentType: { type: "string", description: "MIME type (image/png, image/jpeg, image/webp, image/gif). Optional when using a data URI or imageUrl." },
          fileName: { type: "string", description: "Optional display filename (e.g. 'slide-01.png')." },
        }),
      },
    ];
    const categories = { name: "list_categories", description: "List current public blog categories. Choose an existing id for categoryId before creating a post.", inputSchema: schema({}) };
    const blogRead: McpToolDefinition[] = [
      { name: "list_posts", description: "Lists the authorized user's blog posts for topic deduplication and context selection.", inputSchema: schema({
        page: { type: "integer", minimum: 1 }, size: { type: "integer", minimum: 1, maximum: 10 }, search: { type: "string" },
      }) },
      { name: "get_post", description: "Reads one of the authorized user's blog posts by id.", inputSchema: schema({ postId: { type: "integer" } }, ["postId"]) },
    ];
    const blogWrite: McpToolDefinition[] = [
      { name: "create_draft", description: "Creates an unpublished blog draft.", inputSchema: postSchema() },
      { name: "publish_post", description: "Publishes a blog post.", inputSchema: postSchema() },
      { name: "update_post", description: "Updates supplied fields of an existing blog post in place. Providing tags replaces all tags. Set status=1 to publish an existing draft (or status=0 to unpublish) instead of creating a duplicate with publish_post. coverImage is an http/https URL; pass an empty string to clear it and fall back to the first body image.", inputSchema: schema({
        wechatPublishedUrl: { type: "string", description: "Register a published mp.weixin.qq.com article link. Send only postId, wechatExternalId and this field." },
        wechatExternalId: { type: "string", description: "Current WeChat draft externalId from the sync receipt." },
        postId: { type: "integer" }, title: { type: "string" }, titleBase64: { type: "string" },
        summary: { type: "string" }, summaryBase64: { type: "string" }, content: { type: "string" },
        contentBase64: { type: "string" }, categoryId: { type: "string" },
        coverImage: { type: "string", description: "Optional custom cover image URL (http/https). Pass empty string to auto-fallback to the first image in content or the default Lyraora cover." },
        tags: { type: "array", items: { type: "string" } },
        status: { type: "integer", enum: [0, 1], description: "0 = draft, 1 = published. Use delete_post for the recycle bin." },
      }, ["postId"]) },
      { name: "mark_post_synced", description: "Backfills the platform-sync record of an existing blog post when the product already exists on the platform (for example a WeChat picture post synced to the draft box before the local post was created, or already published there). Only records the link so the post shows as synced with its external URL; it sends nothing to the platform and creates no new draft. For WeChat picture drafts synced with sync_wechat_pictures_to_draft, prefer passing postId there instead.", inputSchema: schema({
        postId: { type: "integer" },
        platform: { type: "string", enum: ["csdn", "juejin", "wechat_mp"] },
        externalId: { type: "string", description: "Platform-side product id (WeChat draft media_id, CSDN/Juejin article id). For a published WeChat article without a known media_id, pass its URL as externalId too." },
        url: { type: "string", description: "Public URL of the platform product, when one exists (published articles)." },
        delivery: { type: "string", enum: ["draft", "published"], description: "Defaults to draft for wechat_mp and published for csdn/juejin." },
      }, ["postId", "platform", "externalId"]) },
      { name: "delete_post", description: "Moves one blog post to the recycle bin. Requires confirm=true.", inputSchema: schema({
        postId: { type: "integer" }, confirm: { type: "boolean" },
      }, ["postId", "confirm"]) },
    ];
    const csdnTools: McpToolDefinition[] = [
      { name: "get_csdn_auth_status", description: "Returns whether the current user has authorized CSDN sync.", inputSchema: schema({}) },
      { name: "sync_post_to_csdn", description: "Synchronizes one owned blog post to CSDN.", inputSchema: schema({ ...syncOptionsSchema, postId: { type: "integer" } }, ["postId"]) },
    ];
    const juejinTools: McpToolDefinition[] = [
      { name: "get_juejin_auth_status", description: "Returns whether the current user has an active Juejin account binding.", inputSchema: schema({}) },
      { name: "publish_article_to_juejin", description: "Creates a local draft and publishes it to the bound Juejin account.", inputSchema: schema({
        title: { type: "string" }, content: { type: "string" }, contentBase64: { type: "string" },
        ...creationMetadata, summary: { type: "string" }, juejinCategoryId: { type: "string" },
        juejinTagIds: { type: "array", items: { type: "string" } },
      }, ["title", "categoryId"]) },
      { name: "sync_post_to_juejin", description: "Synchronizes one owned local blog post to Juejin.", inputSchema: schema({
        ...syncOptionsSchema, postId: { type: "integer" }, juejinCategoryId: { type: "string" },
        juejinTagIds: { type: "array", items: { type: "string" } },
      }, ["postId"]) },
    ];
    const wechatTools: McpToolDefinition[] = [
      { name: "get_wechat_mp_auth_status", description: "Returns whether the current user has bound a WeChat Official Account and how drafts are delivered.", inputSchema: schema({}) },
      { name: "sync_post_to_wechat_mp", description: "Synchronizes one owned blog post into the bound WeChat Official Account draft box. Set force=true to resync. Native picture posts create a new WeChat draft.", inputSchema: schema({
        postId: { type: "integer" }, force: { type: "boolean" },
      }, ["postId"]) },
      { name: "publish_article_to_wechat_mp", description: "Creates a local draft and synchronizes it into the bound WeChat Official Account draft box.", inputSchema: schema({
        title: { type: "string" }, content: { type: "string" }, contentBase64: { type: "string" },
        ...creationMetadata, summary: { type: "string" }, force: { type: "boolean" },
      }, ["title", "categoryId"]) },
      { name: "sync_wechat_pictures_to_draft", description: "Creates a native WeChat Official Account picture-post / Xiaolvshu (贴图/小绿书, article_type=newspic) draft from ordered owned media assetIds, a title (1-32 chars), and a caption (1-1000 chars). If your images are local files not yet in Lyraora, upload each image first with upload_media_asset to obtain its assetId. Saves a local picture post and a WeChat draft, returning localPostId. Requires blog:write and wechat_mp:publish. Never publishes directly.", inputSchema: schema({
        ...creationMetadata, title: { type: "string", description: "Picture-post title (1 to 32 characters)." },
        caption: { type: "string", description: "Picture-post caption/body text (1 to 1000 characters)." },
        assetIds: {
          type: "array",
          items: { type: "integer", minimum: 1 },
          minItems: 1,
          maxItems: 20,
          description: "Ordered list of 1 to 20 unique owned media assetIds to upload as picture-post slides.",
        },
        restoreOnly: { type: "boolean", description: "Recover a historical receipt from the original input without creating a new WeChat draft." },
        previewId: { type: "string", description: "Optional historical Agent preview UUID for restoreOnly." },
        force: { type: "boolean", description: "Set true to bypass content-hash deduplication and create a brand-new draft." },
        postId: { type: "integer", minimum: 1, description: "Optional local blog post id representing this picture post. When given, the synced draft is linked to that post so it shows as WeChat-synced instead of unsynced. Requires blog:write." },
      }, ["title", "caption", "assetIds"]) },
    ];
    const dualTools: McpToolDefinition[] = [
      { name: "publish_to_both", description: "Publishes one article to the local blog and its bound CSDN account.", inputSchema: schema({
        ...sourceLinkSchema,
        title: { type: "string" }, content: { type: "string" }, contentBase64: { type: "string" },
        summary: { type: "string" }, ...creationMetadata,
      }, ["title", "categoryId"]) },
    ];
    if (server.key === "unified") {
      return [categories, ...workspaceTools, ...blogRead, ...blogWrite, ...csdnTools, ...juejinTools, ...wechatTools];
    }
    if (server.key === "blog") return [categories, ...blogRead, ...blogWrite];
    if (server.key === "csdn") return csdnTools;
    if (server.key === "juejin") return [categories, ...juejinTools];
    if (server.key === "wechat_mp") return [categories, ...wechatTools];
    if (server.key === "dual") return [categories, ...dualTools];
    return [];
  }

  async call(path: string, principal: McpPrincipal, callId: string | number, name: string, args: Record<string, unknown>) {
    if (!this.isEnabled(path)) throw new McpToolError("MCP_DISABLED", "This MCP server is disabled");
    if (name === "list_categories" && mcpServerFor(path)?.key !== "csdn") {
      return result({ categories: await this.blog.categories(principal.userId) });
    }
    switch (mcpServerFor(path)?.key) {
      case "unified":
        return this.callUnified(principal, callId, name, args);
      case "blog":
        return this.callBlog(principal, callId, name, args);
      case "csdn":
        return this.callCsdn(principal, callId, name, args);
      case "juejin":
        return this.callJuejin(principal, callId, name, args);
      case "wechat_mp":
        return this.callWechatMp(principal, callId, name, args);
      case "dual":
        return this.callDual(principal, callId, name, args);
      default:
        throw new McpToolError("UNKNOWN_SERVER", "Unknown MCP server");
    }
  }

  private callUnified(principal: McpPrincipal, callId: string | number, name: string, args: Record<string, unknown>) {
    if (name === "notify_task_completed") return this.notifyTask(principal, args, "completed");
    if (name === "notify_task_failed") return this.notifyTask(principal, args, "failed");
    if ([
      "list_conversations",
      "get_conversation",
      "list_projects",
      "create_project",
      "bind_conversation_project",
      "get_project_knowledge",
      "read_project_document",
      "save_project_document",
      "review_project_document",
      "search_project_history",
      "get_media_asset",
      "upload_media_asset",
    ].includes(name)) {
      return this.callWorkspace(principal, callId, name, args);
    }
    if (["list_posts", "get_post", "create_draft", "publish_post", "update_post", "mark_post_synced", "delete_post"].includes(name)) {
      return this.callBlog(principal, callId, name, args);
    }
    if (["get_csdn_auth_status", "sync_post_to_csdn"].includes(name)) {
      return this.callCsdn(principal, callId, name, args);
    }
    if (["get_juejin_auth_status", "publish_article_to_juejin", "sync_post_to_juejin"].includes(name)) {
      return this.callJuejin(principal, callId, name, args);
    }
    if (["get_wechat_mp_auth_status", "sync_post_to_wechat_mp", "publish_article_to_wechat_mp", "sync_wechat_pictures_to_draft"].includes(name)) {
      return this.callWechatMp(principal, callId, name, args);
    }
    throw new McpToolError("UNKNOWN_TOOL", `Unknown tool: ${name}`);
  }

  private async notifyTask(principal: McpPrincipal, args: Record<string, unknown>, event: "completed" | "failed") {
    this.requireScope(principal, "mail:notify");
    if (Object.keys(args).some(key => !["taskId", "title", "summary"].includes(key))
      || typeof args.taskId !== "string" || !/^[A-Za-z0-9._:-]{1,60}$/.test(args.taskId)
      || typeof args.title !== "string" || !args.title.trim() || args.title.length > 160 || /[\r\n]/.test(args.title)
      || typeof args.summary !== "string" || !args.summary.trim() || args.summary.length > 10000) {
      throw new McpToolError("INVALID_ARGUMENT", "Provide a stable taskId, single-line title and plain-text summary only");
    }
    if (!this.mail) throw new McpToolError("MAIL_UNAVAILABLE", "Email notifications are not configured");
    const { enabled, email } = await this.mail.recipient(principal.userId, event);
    if (!enabled) throw new McpToolError("NOTIFICATIONS_DISABLED", "Enable this event in Settings > Notifications first");
    if (!email) throw new McpToolError("EMAIL_REQUIRED", "Link an email address to your Lyraora account first");
    const status = await this.mail.send(principal.userId, {
      clientRequestId: `mcp:${args.taskId}`, recipientEmail: email,
      subject: `[Lyraora] ${event === "completed" ? "任务已完成" : "任务失败"} · ${args.title.trim()}`, message: args.summary.trim(),
    });
    return result({ ok: status === "SENT", status, taskId: args.taskId }, status !== "SENT");
  }

  private async callWorkspace(principal: McpPrincipal, callId: string | number, name: string, args: Record<string, unknown>) {
    if (!this.workspace || typeof this.workspace.listConversations !== "function") {
      throw new McpToolError("WORKSPACE_UNAVAILABLE", "Agent workspace service is not configured");
    }
    if (name === "list_conversations") {
      this.requireScope(principal, "workspace:read");
      const projectId = args.projectId === undefined || args.projectId === null
        ? undefined
        : positiveIdArg(args.projectId, "projectId");
      const data = await this.workspace.listConversations({
        userId: principal.userId,
        page: integerArg(args.page, 1, 1_000),
        size: integerArg(args.size, 20, 50),
        search: stringArg(args.search, "", 100),
        ...(projectId ? { projectId } : {}),
      });
      return result({ ok: true, ...(isRecord(data) ? data : { data }) });
    }
    if (name === "get_conversation") {
      this.requireScope(principal, "workspace:read");
      const conversationId = positiveIdArg(args.conversationId, "conversationId");
      const limit = args.limit === undefined ? undefined : integerArg(args.limit, 40, 80);
      const offset = args.offset === undefined ? undefined : nonNegativeIntegerArg(args.offset, "offset");
      const data = await this.workspace.getConversation({
        userId: principal.userId,
        conversationId,
        ...(limit !== undefined ? { limit } : {}),
        ...(offset !== undefined ? { offset } : {}),
        ...(args.includeTraces === true ? { includeTraces: true } : {}),
      });
      return result({ ok: true, ...(isRecord(data) ? data : { data }) });
    }
    if (name === "list_projects") {
      this.requireScope(principal, "workspace:read");
      const data = await this.workspace.listProjects({
        userId: principal.userId,
        page: integerArg(args.page, 1, 1_000),
      });
      return result({ ok: true, ...(isRecord(data) ? data : { data }) });
    }
    if (name === "create_project") {
      this.requireScope(principal, "workspace:write");
      const projectName = stringArg(args.name, "", 80, true).trim();
      const project = await this.workspace.createProject({ userId: principal.userId, name: projectName });
      return result({ ok: true, project });
    }
    if (name === "bind_conversation_project") {
      this.requireScope(principal, "workspace:write");
      const conversationId = positiveIdArg(args.conversationId, "conversationId");
      const projectId = args.projectId === null || args.projectId === undefined || args.projectId === 0
        ? null
        : positiveIdArg(args.projectId, "projectId");
      const binding = await this.workspace.bindConversationProject({
        userId: principal.userId,
        conversationId,
        projectId,
      });
      return result({ ok: true, ...(isRecord(binding) ? binding : { binding }) });
    }
    if (name === "get_project_knowledge") {
      this.requireScope(principal, "workspace:read");
      const projectId = positiveIdArg(args.projectId, "projectId");
      const overview = await this.workspace.getProjectKnowledge({ userId: principal.userId, projectId });
      return result({ ok: true, ...(isRecord(overview) ? overview : { overview }) });
    }
    if (name === "read_project_document") {
      this.requireScope(principal, "workspace:read");
      const projectId = positiveIdArg(args.projectId, "projectId");
      const docPath = stringArg(args.path, "", 160, true).trim();
      const version = args.version === undefined || args.version === null
        ? undefined
        : positiveIdArg(args.version, "version");
      const doc = await this.workspace.readProjectDocument({
        userId: principal.userId,
        projectId,
        path: docPath,
        ...(version !== undefined ? { version } : {}),
      });
      return result({ ok: true, ...(isRecord(doc) ? doc : { document: doc }) });
    }
    if (name === "save_project_document") {
      this.requireScope(principal, "workspace:write");
      const projectId = positiveIdArg(args.projectId, "projectId");
      const docPath = stringArg(args.path, "", 160, true).trim();
      const expectedVersion = nonNegativeIntegerArg(args.expectedVersion, "expectedVersion");
      const content = readContent(args);
      if (content.length > 32_000) {
        throw new McpToolError("INVALID_ARGUMENT", "project document content must be at most 32000 characters");
      }
      const state = args.state === "confirmed" ? "confirmed" : "proposal";
      const conversationId = args.conversationId === undefined || args.conversationId === null
        ? undefined
        : positiveIdArg(args.conversationId, "conversationId");
      const saved = await this.workspace.saveProjectDocument({
        userId: principal.userId,
        projectId,
        path: docPath,
        expectedVersion,
        content,
        state,
        ...(conversationId !== undefined ? { conversationId } : {}),
        requestId: await this.idempotencyKey(principal, name, {
          projectId,
          path: docPath,
          expectedVersion,
          content,
          state,
          conversationId: conversationId ?? 0,
        }),
      });
      return result({ ok: true, ...(isRecord(saved) ? saved : { saved }) });
    }
    if (name === "review_project_document") {
      this.requireScope(principal, "workspace:write");
      const projectId = positiveIdArg(args.projectId, "projectId");
      const docPath = stringArg(args.path, "", 160, true).trim();
      const expectedVersion = positiveIdArg(args.expectedVersion, "expectedVersion");
      const state = args.state;
      if (state !== "proposal" && state !== "confirmed" && state !== "locked") {
        throw new McpToolError("INVALID_ARGUMENT", "state must be proposal, confirmed, or locked");
      }
      const reviewed = await this.workspace.reviewProjectDocument({
        userId: principal.userId,
        projectId,
        path: docPath,
        expectedVersion,
        state,
        requestId: await this.idempotencyKey(principal, name, {
          projectId,
          path: docPath,
          expectedVersion,
          state,
        }),
      });
      return result({ ok: true, ...(isRecord(reviewed) ? reviewed : { reviewed }) });
    }
    if (name === "search_project_history") {
      this.requireScope(principal, "workspace:read");
      const projectId = positiveIdArg(args.projectId, "projectId");
      const query = stringArg(args.query, "", 120);
      const conversationId = args.conversationId === undefined || args.conversationId === null
        ? undefined
        : positiveIdArg(args.conversationId, "conversationId");
      const limit = args.limit === undefined ? undefined : integerArg(args.limit, 8, 15);
      const hits = await this.workspace.searchProjectHistory({
        userId: principal.userId,
        projectId,
        query,
        ...(conversationId !== undefined ? { conversationId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      return result({ ok: true, ...(isRecord(hits) ? hits : { hits }) });
    }
    if (name === "get_media_asset") {
      this.requireScope(principal, "workspace:read");
      if (typeof this.workspace.getMediaAsset !== "function") {
        throw new McpToolError("WORKSPACE_UNAVAILABLE", "Media asset inspection is not configured");
      }
      const hasSingle = args.assetId !== undefined && args.assetId !== null;
      const hasBatch = args.assetIds !== undefined && args.assetIds !== null;
      if (!hasSingle && !hasBatch) {
        throw new McpToolError("INVALID_ARGUMENT", "assetId or assetIds is required");
      }
      let assetId: number | undefined;
      let assetIds: number[] | undefined;
      if (hasSingle) {
        assetId = positiveIdArg(args.assetId, "assetId");
      } else {
        if (!Array.isArray(args.assetIds) || args.assetIds.length === 0 || args.assetIds.length > 12) {
          throw new McpToolError("INVALID_ARGUMENT", "assetIds must be an array of 1 to 12 positive integers");
        }
        assetIds = args.assetIds.map((item) => positiveIdArg(item, "assetIds[]"));
      }
      const includeImage = typeof args.includeImage === "boolean" ? args.includeImage : Boolean(hasSingle);
      const payload = await this.workspace.getMediaAsset({
        userId: principal.userId,
        ...(assetId !== undefined ? { assetId } : {}),
        ...(assetIds !== undefined ? { assetIds } : {}),
        includeImage,
      });
      const record = isRecord(payload) ? payload : { data: payload };
      const rawInline = Array.isArray(record.inlineImages) ? record.inlineImages : [];
      const metadata: Record<string, unknown> = { ok: true };
      for (const [key, value] of Object.entries(record)) {
        if (key !== "inlineImages") metadata[key] = value;
      }
      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
        { type: "text", text: JSON.stringify(metadata) },
      ];
      for (const item of rawInline) {
        if (isRecord(item) && typeof item.dataBase64 === "string" && typeof item.mimeType === "string" && item.dataBase64.length > 0) {
          content.push({ type: "image", data: item.dataBase64, mimeType: item.mimeType });
        }
      }
      return { structuredContent: metadata, content };
    }
    if (name === "upload_media_asset") {
      this.requireScope(principal, "workspace:write");
      if (!this.mediaUpload) {
        throw new McpToolError("MEDIA_UPLOAD_UNAVAILABLE", "Media upload service is not configured");
      }
      const hasBase64 = typeof args.imageBase64 === "string" && args.imageBase64.trim().length > 0;
      const hasUrl = typeof args.imageUrl === "string" && args.imageUrl.trim().length > 0;
      if (hasBase64 === hasUrl) {
        throw new McpToolError("INVALID_ARGUMENT", "Provide exactly one of imageBase64 or imageUrl");
      }
      const explicitType = optionalString(args.contentType, 80)?.trim().toLowerCase() ?? "";
      let bytes: Uint8Array;
      let resolvedType: string;
      if (hasBase64) {
        const decoded = decodeImageBase64(args.imageBase64 as string, explicitType);
        bytes = decoded.bytes;
        resolvedType = decoded.contentType;
      } else {
        const fetched = await fetchPublicImage(args.imageUrl as string, explicitType);
        bytes = fetched.bytes;
        resolvedType = fetched.contentType;
      }
      const rawName = optionalString(args.fileName, 160)?.trim() ?? "";
      const fileName = rawName ? rawName.replace(/[\r\n\0/\\]+/g, "_").slice(0, 160) : `mcp-upload.${extensionForMime(resolvedType)}`;
      const uploaded = await this.mediaUpload.uploadImage({
        userId: principal.userId,
        fileName,
        contentType: resolvedType,
        bytes,
      });
      return result({ ok: true, ...uploaded });
    }
    throw new McpToolError("UNKNOWN_TOOL", `Unknown workspace tool: ${name}`);
  }

  private async callBlog(principal: McpPrincipal, callId: string | number, name: string, args: Record<string, unknown>) {
    if (name === "list_posts") {
      this.requireScope(principal, "blog:read");
      const posts = await this.blog.list(principal.userId, integerArg(args.page, 1), integerArg(args.size, 10, 10), stringArg(args.search, "", 200));
      return result({ ok: true, posts });
    }
    if (name === "get_post") {
      this.requireScope(principal, "blog:read");
      return result({ ok: true, post: await this.blog.get(principal.userId, positiveIntegerArg(args.postId)) });
    }
    if (name === "create_draft" || name === "publish_post") {
      this.requireScope(principal, "blog:write");
      const content = readContent(args);
      const title = stringArg(args.title, "", 300, true);
      const summary = optionalString(args.summary, 2_000) ?? null;
      const categoryId = requiredCategory(args);
      const coverImage = optionalString(args.coverImage, 2_000)?.trim() || null;
      const tags = stringArray(args.tags, 8, 100) ?? null;
      const publish = name === "publish_post";
      const post = await this.blog.create({
        userId: principal.userId,
        idempotencyKey: await this.idempotencyKey(principal, name, {
          title, content, summary, categoryId, tags, publish,
          ...(coverImage ? { coverImage } : {}),
        }),
        title, content, summary, categoryId, tags, publish,
        ...(coverImage ? { coverImage } : {}),
      });
      return result({ ok: true, postId: objectId(post), published: name === "publish_post" });
    }
    if (name === "update_post") {
      this.requireScope(principal, "blog:write");
      const input: Record<string, unknown> = {};
      const title = optionalString(args.title, 300) ?? decodeOptionalBase64(args.titleBase64, "titleBase64");
      const summary = optionalString(args.summary, 2_000) ?? decodeOptionalBase64(args.summaryBase64, "summaryBase64");
      if (title !== undefined && title !== null) input.title = title;
      if (summary !== undefined && summary !== null) input.summary = summary;
      if (args.content !== undefined || args.contentBase64 !== undefined) input.content = readContent(args);
      if (args.categoryId !== undefined && args.categoryId !== null) input.categoryId = stringArg(args.categoryId, "", 200, true);
      if (args.coverImage !== undefined && args.coverImage !== null) input.coverImage = stringArg(args.coverImage, "", 2_000);
      if (args.tags !== undefined && args.tags !== null) input.tags = stringArray(args.tags, 8, 100);
      if (args.wechatPublishedUrl !== undefined || args.wechatExternalId !== undefined) {
        input.wechatPublishedUrl = stringArg(args.wechatPublishedUrl, "", 2048, true);
        input.wechatExternalId = stringArg(args.wechatExternalId, "", 200, true);
      }
      if (args.status !== undefined && args.status !== null) {
        if (args.status !== 0 && args.status !== 1) {
          throw new McpToolError("INVALID_ARGUMENT", "status must be 0 (draft) or 1 (published)");
        }
        input.status = args.status;
      }
      const post = await this.blog.update(principal.userId, positiveIntegerArg(args.postId), input);
      return result({ ok: true, postId: objectId(post), updated: true, ...postSyncState(post) });
    }
    if (name === "mark_post_synced") {
      this.requireScope(principal, "blog:write");
      const platform = args.platform;
      if (platform !== "csdn" && platform !== "juejin" && platform !== "wechat_mp") {
        throw new McpToolError("INVALID_ARGUMENT", "platform must be csdn, juejin or wechat_mp");
      }
      const externalId = stringArg(args.externalId, "", 200, true).trim();
      if (!externalId) throw new McpToolError("INVALID_ARGUMENT", "externalId must not be blank");
      const url = optionalString(args.url, 2_000)?.trim() || null;
      if (url && !/^https?:\/\//.test(url)) {
        throw new McpToolError("INVALID_ARGUMENT", "url must be an http/https URL");
      }
      const delivery = args.delivery === undefined || args.delivery === null
        ? (platform === "wechat_mp" ? "draft" : "published")
        : args.delivery;
      if (delivery !== "draft" && delivery !== "published") {
        throw new McpToolError("INVALID_ARGUMENT", "delivery must be draft or published");
      }
      const post = await this.blog.linkPlatformSync(principal.userId, positiveIntegerArg(args.postId), {
        platform, externalId, url, delivery,
      });
      return result({ ok: true, postId: objectId(post), platform, externalId, url, delivery, ...postSyncState(post) });
    }
    if (name === "delete_post") {
      this.requireScope(principal, "blog:write");
      if (args.confirm !== true) return result({ ok: false, error: "CONFIRMATION_REQUIRED", message: "Set confirm=true to move this post to the recycle bin." }, true);
      const postId = positiveIntegerArg(args.postId);
      await this.blog.delete(principal.userId, postId);
      return result({ ok: true, postId, deleted: true });
    }
    throw new McpToolError("UNKNOWN_TOOL", `Unknown blog tool: ${name}`);
  }

  private async callCsdn(principal: McpPrincipal, callId: string | number, name: string, args: Record<string, unknown>) {
    if (name === "get_csdn_auth_status") {
      this.requireScope(principal, "csdn:status");
      const state = await this.credentials.status(principal.userId, "csdn");
      return result({ ok: true, authorized: state.status === "AUTHORIZED", status: state.status, accountName: state.accountName });
    }
    if (name === "sync_post_to_csdn") {
      this.requireScope(principal, "csdn:publish");
      const postId = positiveIntegerArg(args.postId);
      const publication = await this.publication.sync({ userId: principal.userId, postId, platform: "csdn", ...syncOptions(args) });
      await this.bill(principal.userId, postId, "csdn-publish", "CSDN 发布成功");
      return result({ ok: true, platform: publication.platform, externalId: publication.externalId, url: publication.url, delivery: publication.delivery });
    }
    throw new McpToolError("UNKNOWN_TOOL", `Unknown CSDN tool: ${name}`);
  }

  private async callJuejin(principal: McpPrincipal, callId: string | number, name: string, args: Record<string, unknown>) {
    if (name === "get_juejin_auth_status") {
      this.requireScope(principal, "juejin:status");
      const state = await this.credentials.status(principal.userId, "juejin");
      return result({ ok: true, status: state.status });
    }
    if (name === "sync_post_to_juejin") {
      this.requireScope(principal, "juejin:publish");
      const postId = positiveIntegerArg(args.postId);
      const publication = await this.publication.sync({
        userId: principal.userId, postId, platform: "juejin", ...syncOptions(args),
        categoryId: optionalString(args.juejinCategoryId, 200) ?? null, tagIds: stringArray(args.juejinTagIds, 50, 200) ?? null,
      });
      await this.bill(principal.userId, postId, "juejin-publish", "掘金发布成功");
      return result({ ok: true, externalId: publication.externalId, url: publication.url, delivery: publication.delivery });
    }
    if (name === "publish_article_to_juejin") {
      this.requireScope(principal, "juejin:publish");
      this.requireScope(principal, "blog:write");
      if (sourceLinkOptions(args).includeSourceLink) {
        throw new McpToolError("INVALID_ARGUMENT", "Publish the local post first, then use sync_post_to_juejin with includeSourceLink.");
      }
      const content = readContent(args);
      const title = stringArg(args.title, "", 300, true);
      const summary = optionalString(args.summary, 2_000) ?? null;
      const draft = await this.blog.create({
        userId: principal.userId,
        idempotencyKey: await this.idempotencyKey(principal, name, { title, content, summary }),
        title, content, summary,
        categoryId: requiredCategory(args), tags: stringArray(args.tags, 8, 100) ?? [], publish: false,
      });
      const postId = objectId(draft);
      try {
        const publication = await this.publication.sync({
          userId: principal.userId, postId, platform: "juejin",
          categoryId: optionalString(args.juejinCategoryId, 200) ?? null, tagIds: stringArray(args.juejinTagIds, 50, 200) ?? null,
        });
        await this.bill(principal.userId, postId, "juejin-publish", "掘金发布成功");
        return result({ ok: true, externalId: publication.externalId, url: publication.url });
      } catch (error) {
        return result({ ok: false, localPostId: postId, error: safeMessage(error) }, true);
      }
    }
    throw new McpToolError("UNKNOWN_TOOL", `Unknown Juejin tool: ${name}`);
  }

  private async callWechatMp(principal: McpPrincipal, callId: string | number, name: string, args: Record<string, unknown>) {
    if (name === "get_wechat_mp_auth_status") {
      this.requireScope(principal, "wechat_mp:status");
      const state = await this.credentials.status(principal.userId, "wechat_mp");
      const detail: Record<string, unknown> = {
        ok: true, authorized: state.status === "AUTHORIZED", status: state.status, accountName: state.accountName,
      };
      if (state.status === "AUTHORIZED") {
        try {
          const saved = await this.credentials.requireForVerification(principal.userId, "wechat_mp");
          const credential = saved.credential as Record<string, unknown>;
          detail.accountType = credential.accountType === "verified" ? "verified" : "personal";
          detail.publishAction = credential.publishAction === "freepublish" ? "freepublish" : "draft";
        } catch {
          // Account mode is advisory; the binding status alone decides whether publishing may proceed.
        }
      }
      return result(detail);
    }
    if (name === "sync_post_to_wechat_mp") {
      this.requireScope(principal, "wechat_mp:publish");
      const postId = positiveIntegerArg(args.postId);
      const publication = await this.publication.sync({
        userId: principal.userId, postId, platform: "wechat_mp", force: args.force === true,
      });
      return result({ ok: true, platform: publication.platform, externalId: publication.externalId, url: publication.url });
    }
    if (name === "publish_article_to_wechat_mp") {
      this.requireScope(principal, "wechat_mp:publish");
      this.requireScope(principal, "blog:write");
      const content = readContent(args);
      const title = stringArg(args.title, "", 300, true);
      const summary = optionalString(args.summary, 2_000) ?? null;
      const draft = await this.blog.create({
        userId: principal.userId,
        idempotencyKey: await this.idempotencyKey(principal, name, { title, content, summary }),
        title, content, summary,
        categoryId: requiredCategory(args), tags: stringArray(args.tags, 8, 100) ?? [], publish: false,
      });
      const postId = objectId(draft);
      try {
        const publication = await this.publication.sync({
          userId: principal.userId, postId, platform: "wechat_mp", force: args.force === true,
        });
        return result({ ok: true, localPostId: postId, externalId: publication.externalId, url: publication.url });
      } catch (error) {
        return result({ ok: false, localPostId: postId, error: safeMessage(error) }, true);
      }
    }
    if (name === "sync_wechat_pictures_to_draft") {
      this.requireScope(principal, "wechat_mp:publish");
      this.requireScope(principal, "blog:write");
      if (!this.wechatPictures) {
        throw new McpToolError("WECHAT_PICTURES_UNAVAILABLE", "WeChat picture draft sync is not configured");
      }
      const title = stringArg(args.title, "", 32, true).trim();
      const caption = stringArg(args.caption, "", 1_000, true).trim();
      if (!title || title.length > 32) {
        throw new McpToolError("INVALID_ARGUMENT", "title must be 1 to 32 characters");
      }
      if (!caption || caption.length > 1_000) {
        throw new McpToolError("INVALID_ARGUMENT", "caption must be 1 to 1000 characters");
      }
      if (!Array.isArray(args.assetIds) || args.assetIds.length === 0 || args.assetIds.length > 20) {
        throw new McpToolError("INVALID_ARGUMENT", "assetIds must be an array of 1 to 20 positive integers");
      }
      const assetIds = args.assetIds.map((item) => positiveIdArg(item, "assetIds[]"));
      if (new Set(assetIds).size !== assetIds.length) {
        throw new McpToolError("INVALID_ARGUMENT", "assetIds must not contain duplicate IDs");
      }
      if ((args.restoreOnly !== undefined && typeof args.restoreOnly !== "boolean")
        || (args.force !== undefined && typeof args.force !== "boolean") || (args.restoreOnly && args.force) || (args.previewId !== undefined &&
        (args.restoreOnly !== true || typeof args.previewId !== "string" || !/^[a-f0-9-]{36}$/.test(args.previewId)))) {
        throw new McpToolError("INVALID_ARGUMENT", "Invalid recovery options");
      }
      try {
        const postId = args.postId == null ? undefined : positiveIdArg(args.postId, "postId");
        const synced = await this.wechatPictures.syncPictureDraft({
          ...(postId ? { postId } : { categoryId: requiredCategory(args), tags: stringArray(args.tags, 8, 100) ?? [] }),
          userId: principal.userId, title, caption, assetIds, force: args.force === true,
          ...(args.restoreOnly === true ? { restoreOnly: true, previewId: args.previewId as string | undefined } : {}),
        });
        // Older picture adapters return only the WeChat receipt. Never retry a successful delivery on link failure.
        if (postId && synced.localPostId == null) {
          try {
            await this.blog.linkPlatformSync(principal.userId, postId, {
              platform: "wechat_mp", externalId: synced.externalId, url: null, delivery: "draft",
            });
            return result({ ok: true, platform: "wechat_mp", ...synced, postId, linked: true });
          } catch {
            return result({ ok: true, platform: "wechat_mp", ...synced, postId, linked: false,
              linkError: "Draft saved. Use mark_post_synced to link the existing receipt." });
          }
        }
        return result({ ok: true, platform: "wechat_mp", ...synced,
          ...(postId ? { postId, linked: synced.localPostId === postId } : {}) });
      } catch (error) {
        if (!(error instanceof PictureSyncError)) throw error;
        return result({ ok: false, localPostId: error.localPostId, error: error.message, outcomeUnknown: error.outcomeUnknown }, true);
      }
    }
    throw new McpToolError("UNKNOWN_TOOL", `Unknown WeChat Official Account tool: ${name}`);
  }

  private async callDual(principal: McpPrincipal, callId: string | number, name: string, args: Record<string, unknown>) {
    if (name === "publish_to_both") {
      this.requireScope(principal, "publish:dual");
      const linkOptions = sourceLinkOptions(args);
      this.requireScope(principal, "blog:write");
      this.requireScope(principal, "csdn:publish");
      const content = readContent(args);
      const title = stringArg(args.title, "", 300, true);
      const summary = optionalString(args.summary, 2_000) ?? null;
      const categoryId = requiredCategory(args);
      const tags = stringArray(args.tags, 8, 100) ?? null;
      const post = await this.blog.create({
        userId: principal.userId,
        idempotencyKey: await this.idempotencyKey(principal, name, { title, content, summary, categoryId, tags }),
        title, content, summary, categoryId, tags, publish: true,
      });
      const localPostId = objectId(post);
      try {
        const publication = await this.publication.sync({ userId: principal.userId, postId: localPostId, platform: "csdn", ...linkOptions });
        await this.bill(principal.userId, localPostId, "csdn-publish", "CSDN 发布成功");
        return result({ ok: true, localPostId, csdnPublished: true, csdnExternalId: publication.externalId, csdnUrl: publication.url, csdnError: null });
      } catch (error) {
        return result({ ok: false, localPostId, csdnPublished: false, csdnExternalId: null, csdnUrl: null, csdnError: safeMessage(error) });
      }
    }
    throw new McpToolError("UNKNOWN_TOOL", `Unknown dual-publish tool: ${name}`);
  }

  private async bill(userId: number, postId: number, bizType: "csdn-publish" | "juejin-publish", remark: string): Promise<void> {
    const points = await this.billing.flatPoints(bizType);
    if (!Number.isSafeInteger(points) || points < 0) throw new PlatformMcpPortError(502, "Billing price is invalid");
    await this.billing.charge({
      userId, bizType, bizKey: `${bizType.startsWith("csdn") ? "csdn" : "juejin"}:${postId}`,
      bizRef: `post:${postId}`, points, remark,
    });
  }

  private requireScope(principal: McpPrincipal, scope: string): void {
    if (!principal.scopes.includes(scope)) throw new McpToolError("INSUFFICIENT_SCOPE", `MCP scope is required: ${scope}`);
  }

  private async idempotencyKey(principal: McpPrincipal, toolName: string, payload: Record<string, unknown>): Promise<string> {
    const canonical = JSON.stringify({ userId: principal.userId, clientId: principal.clientId, toolName, payload });
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
    let binary = "";
    for (const byte of digest) binary += String.fromCharCode(byte);
    return `mcp:v2:${btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
  }
}

function requiredCategory(args: Record<string, unknown>): string {
  if (typeof args.categoryId !== "string" || !args.categoryId.trim() || args.categoryId.length > 200) {
    throw new McpToolError("INVALID_ARGUMENT", "categoryId is required. Call list_categories and choose an existing id.");
  }
  return args.categoryId.trim();
}

const creationMetadata = {
  categoryId: { type: "string", minLength: 1, maxLength: 200, description: "Local category id from list_categories. Required for new posts. Omit when linking by postId." },
  tags: { type: "array", maxItems: 8, items: { type: "string", maxLength: 100 } },
};

const sourceLinkSchema = {
  includeSourceLink: {
    type: "boolean", default: false,
    description: "Append the Lyraora article URL to the outgoing copy. Requires a published local post.",
  },
};

const syncOptionsSchema = {
  ...sourceLinkSchema,
  delivery: { type: "string", enum: ["draft", "published"], default: "published" },
};

function syncOptions(args: Record<string, unknown>) {
  const delivery = args.delivery;
  if (delivery !== undefined && delivery !== "draft" && delivery !== "published") {
    throw new McpToolError("INVALID_ARGUMENT", "delivery must be draft or published");
  }
  return { ...sourceLinkOptions(args), ...(delivery ? { delivery } as const : {}) };
}

function sourceLinkOptions(args: Record<string, unknown>) {
  if (args.includeSourceLink !== undefined && typeof args.includeSourceLink !== "boolean") {
    throw new McpToolError("INVALID_ARGUMENT", "includeSourceLink must be a boolean");
  }
  return args.includeSourceLink === true ? { includeSourceLink: true } : {};
}

function schema(properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return { type: "object", properties, ...(required.length ? { required } : {}) };
}
function postSchema(): Record<string, unknown> {
  return schema({ title: { type: "string" }, content: { type: "string" },
    contentBase64: { type: "string", description: "UTF-8 article content encoded as Base64. Use only when an upstream proxy blocks literal content." },
    summary: { type: "string" }, ...creationMetadata,
    coverImage: { type: "string", description: "Optional custom cover image URL (http/https). Omit to auto-use the first image in content or the default Lyraora cover." },
    }, ["title", "categoryId"]);
}
function result(data: Record<string, unknown>, isError = false) {
  return { structuredContent: data, content: [{ type: "text" as const, text: JSON.stringify(data) }], ...(isError ? { isError: true } : {}) };
}
function positiveIntegerArg(value: unknown): number {
  return positiveIdArg(value, "postId");
}
function positiveIdArg(value: unknown, field: string): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  throw new McpToolError("INVALID_ARGUMENT", `${field} must be a positive integer`);
}
function nonNegativeIntegerArg(value: unknown, field: string): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  throw new McpToolError("INVALID_ARGUMENT", `${field} must be a non-negative integer`);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function integerArg(value: unknown, fallback: number, maximum = 50): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new McpToolError("INVALID_ARGUMENT", "numeric argument is invalid");
  return Math.min(maximum, Math.max(1, value));
}
function stringArg(value: unknown, fallback: string, maximum: number, required = false): string {
  if (value === undefined || value === null) {
    if (required) throw new McpToolError("INVALID_ARGUMENT", "required string argument is missing");
    return fallback;
  }
  if (typeof value !== "string" || (required && !value.trim()) || value.length > maximum) {
    throw new McpToolError("INVALID_ARGUMENT", "string argument is invalid");
  }
  return value;
}
function optionalString(value: unknown, maximum: number): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== "string" || value.length > maximum) throw new McpToolError("INVALID_ARGUMENT", "string argument is invalid");
  return value;
}
function stringArray(value: unknown, maxItems: number, maxLength: number): string[] | null | undefined {
  if (value === undefined || value === null) return value;
  if (!Array.isArray(value) || value.length > maxItems || value.some((item) => typeof item !== "string" || item.length > maxLength)) {
    throw new McpToolError("INVALID_ARGUMENT", "string array argument is invalid");
  }
  return value as string[];
}
function readContent(args: Record<string, unknown>): string {
  if (args.content !== undefined && args.content !== null) return stringArg(args.content, "", 2 * 1024 * 1024, true);
  if (typeof args.contentBase64 !== "string" || args.contentBase64.length > 2_800_000) {
    throw new McpToolError("INVALID_ARGUMENT", "content or contentBase64 is required");
  }
  try {
    const bytes = Uint8Array.from(atob(args.contentBase64), (character) => character.charCodeAt(0));
    if (bytes.byteLength > 2 * 1024 * 1024) throw new Error("too large");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch { throw new McpToolError("INVALID_ARGUMENT", "contentBase64 must contain bounded UTF-8 content"); }
}
function decodeOptionalBase64(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length > 300_000) throw new McpToolError("INVALID_ARGUMENT", `${field} is invalid`);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(value), (item) => item.charCodeAt(0))); }
  catch { throw new McpToolError("INVALID_ARGUMENT", `${field} must contain Base64 UTF-8 text`); }
}
function objectId(value: unknown): number {
  if (value && typeof value === "object" && Number.isSafeInteger((value as Record<string, unknown>).id)) {
    return (value as { id: number }).id;
  }
  throw new PlatformMcpPortError(502, "Content returned an invalid article");
}
function postSyncState(post: unknown): Record<string, unknown> {
  if (!isRecord(post)) return {};
  const state: Record<string, unknown> = {};
  if (typeof post.status === "number") state.status = post.status;
  if (typeof post.wechatMpSynced === "boolean") state.wechatMpSynced = post.wechatMpSynced;
  if (Array.isArray(post.platformSync)) state.platformSync = post.platformSync;
  return state;
}
function safeMessage(error: unknown): string {
  return error instanceof Error && error.message.length <= 300 ? error.message : "Publication failed";
}

const ALLOWED_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_BASE64_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_URL_IMAGE_BYTES = 10 * 1024 * 1024;

function normalizeImageMime(raw: string): string {
  const base = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  return base === "image/jpg" ? "image/jpeg" : base;
}

function extensionForMime(mime: string): string {
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/webp") return "webp";
  if (mime === "image/gif") return "gif";
  return "png";
}

function decodeImageBase64(raw: string, explicitType: string): { bytes: Uint8Array; contentType: string } {
  let payload = raw.trim();
  let mime = normalizeImageMime(explicitType);
  const dataUri = /^data:([^;,]+);base64,([\s\S]+)$/i.exec(payload);
  if (dataUri) {
    if (!mime) mime = normalizeImageMime(dataUri[1]);
    payload = dataUri[2].trim();
  }
  if (!ALLOWED_IMAGE_MIME_TYPES.has(mime)) {
    throw new McpToolError("INVALID_ARGUMENT", "contentType must be image/png, image/jpeg, image/webp, or image/gif");
  }
  const clean = payload.replace(/\s+/g, "");
  if (!clean || clean.length > Math.ceil(MAX_BASE64_IMAGE_BYTES * 4 / 3) + 16) {
    throw new McpToolError("INVALID_ARGUMENT", "imageBase64 is empty or exceeds the 8MB image limit");
  }
  let binary: string;
  try { binary = atob(clean); }
  catch { throw new McpToolError("INVALID_ARGUMENT", "imageBase64 is not valid Base64"); }
  if (binary.length === 0 || binary.length > MAX_BASE64_IMAGE_BYTES) {
    throw new McpToolError("INVALID_ARGUMENT", "imageBase64 is empty or exceeds the 8MB image limit");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { bytes, contentType: mime };
}

function isPrivateOrBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host.startsWith("[")) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

async function fetchPublicImage(rawUrl: string, explicitType: string): Promise<{ bytes: Uint8Array; contentType: string }> {
  let url: URL;
  try { url = new URL(rawUrl.trim()); }
  catch { throw new McpToolError("INVALID_ARGUMENT", "imageUrl must be a valid HTTPS URL"); }
  if (url.protocol !== "https:" || url.username || url.password || isPrivateOrBlockedHost(url.hostname)) {
    throw new McpToolError("INVALID_ARGUMENT", "imageUrl must be a public HTTPS URL");
  }
  let response: Response;
  try {
    response = await fetch(url.toString(), { method: "GET", redirect: "manual", signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new McpToolError("IMAGE_FETCH_FAILED", "Failed to download image from imageUrl");
  }
  if (response.status >= 300 && response.status < 400) {
    throw new McpToolError("INVALID_ARGUMENT", "imageUrl redirects are not supported; provide the final HTTPS image URL");
  }
  if (!response.ok) {
    throw new McpToolError("IMAGE_FETCH_FAILED", `imageUrl returned HTTP ${response.status}`);
  }
  const mime = normalizeImageMime(explicitType || response.headers.get("content-type") || "");
  if (!ALLOWED_IMAGE_MIME_TYPES.has(mime)) {
    throw new McpToolError("INVALID_ARGUMENT", "imageUrl must return image/png, image/jpeg, image/webp, or image/gif");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new McpToolError("IMAGE_FETCH_FAILED", "imageUrl response body is empty");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_URL_IMAGE_BYTES) {
        await reader.cancel();
        throw new McpToolError("INVALID_ARGUMENT", "Remote image exceeds the 10MB limit");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  if (total === 0) throw new McpToolError("IMAGE_FETCH_FAILED", "Remote image is empty");
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return { bytes, contentType: mime };
}
