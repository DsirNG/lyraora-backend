import assert from "node:assert/strict";
import test from "node:test";
import { handleMcpTransportRequest } from "../.test-build/controllers/mcp-transport-controller.js";
import { PlatformMcpService } from "../.test-build/services/platform-mcp-service.js";

test("update_post forwards a WeChat link with the exact sync receipt", async () => {
  const { service, oauth, calls } = fixture();
  const link = { wechatPublishedUrl: "https://mp.weixin.qq.com/s/abc", wechatExternalId: "wx1" };
  const res = await handleMcpTransportRequest(request("/api/mcp", "tools/call", 1, {
    name: "update_post", arguments: {postId: 71, ...link},
  }, "full"), oauth, service);
  assert.equal((await res.json()).result.structuredContent.ok, true);
  assert.deepEqual(calls, [["update",22,71,link]]);
});

function fixture() {
  const calls = [];
  const principalByToken = new Map([
    ["full", { userId: 22, clientId: "client-a", scopes: ["blog:write", "blog:read", "csdn:publish", "csdn:status", "csdn:authorize", "wechat_mp:status", "wechat_mp:publish"] }],
    ["publisher", { userId: 22, clientId: "publisher", scopes: ["csdn:publish", "juejin:publish","blog:write","publish:dual"] }],
    ["read", { userId: 23, clientId: "client-b", scopes: ["blog:read"] }],
    ["wechat_status", { userId: 24, clientId: "client-c", scopes: ["wechat_mp:status"] }],
  ]);
  const oauth = {
    async authenticateBearer(value) {
      return value?.startsWith("Bearer ") ? principalByToken.get(value.slice(7)) ?? null : null;
    },
    publicBaseUrl() { return "https://dinqor.cn"; },
  };
  const blog = {
    async list(...args) { calls.push(["list", ...args]); return { records: [] }; },
    async get(...args) { calls.push(["get", ...args]); return { id: args[1], userId: args[0] }; },
    async create(input) { calls.push(["create", input]); return { id: 601 }; },
    async update(...args) { calls.push(["update", ...args]); return { id: args[1] }; },
    async delete(...args) { calls.push(["delete", ...args]); },
  };
  const publication = { async sync(input) { calls.push(["sync", input]); return { ...input, externalId: "provider-7", url: "https://provider.test/7" }; } };
  const billing = {
    async flatPoints(type) { calls.push(["price", type]); return 10; },
    async charge(input) { calls.push(["charge", input]); },
  };
  const credentials = { async status(...args) { calls.push(["credential-status", ...args]); return { status: "NOT_AUTHORIZED" }; } };
  return {
    calls, oauth,
    service: new PlatformMcpService(blog, publication, billing, credentials,
      { blog: true, csdn: true, dual: true, juejin: true, wechat_mp: true }),
  };
}

function request(path, method, id, params, token) {
  return new Request(`https://dinqor.cn${path}`, {
    method: "POST",
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
  });
}

test("MCP Streamable HTTP challenge, initialize, discovery and scope checks follow OAuth identity", async () => {
  const value = fixture();
  const challenged = await handleMcpTransportRequest(new Request("https://dinqor.cn/api/mcp/csdn", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  }), value.oauth, value.service);
  assert.equal(challenged.status, 401);
  assert.match(challenged.headers.get("www-authenticate"), /oauth-protected-resource/);

  const initialized = await handleMcpTransportRequest(request("/api/mcp", "initialize", 1, {
    protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" },
  }, "full"), value.oauth, value.service);
  const initializedBody = await initialized.json();
  assert.equal(initializedBody.result.serverInfo.name, "xander-blog");

  const tools = await handleMcpTransportRequest(request("/api/mcp/csdn", "tools/list", 2, {}, "full"), value.oauth, value.service);
  assert.equal((await tools.json()).result.tools.some((tool) => tool.name === "sync_post_to_csdn"), true);
  const refused = await handleMcpTransportRequest(request("/api/mcp/csdn", "tools/call", 3, {
    name: "sync_post_to_csdn", arguments: { postId: 88 },
  }, "read"), value.oauth, value.service);
  const refusedBody = await refused.json();
  assert.equal(refusedBody.result.isError, true);
  assert.equal(value.calls.some((call) => call[0] === "sync"), false);

  const published = await handleMcpTransportRequest(request("/api/mcp/csdn", "tools/call", 4, {
    name: "sync_post_to_csdn", arguments: { postId: 88 },
  }, "full"), value.oauth, value.service);
  assert.equal((await published.json()).result.structuredContent.externalId, "provider-7");
  const sync = value.calls.find((call) => call[0] === "sync")[1];
  assert.deepEqual(sync, { userId: 22, postId: 88, platform: "csdn" });
  assert.equal(value.calls.find((call) => call[0] === "charge")[1].bizKey, "csdn:88");
});

test("MCP blog tools use the OAuth owner and idempotent content request, never caller identity headers", async () => {
  const value = fixture();
  const response = await handleMcpTransportRequest(request("/mcp", "tools/call", "turn-1", {
    name: "publish_post", arguments: { categoryId: "ai", title: "Hello", contentBase64: Buffer.from("large enough article body").toString("base64") },
  }, "full"), value.oauth, value.service);
  const body = await response.json();
  assert.equal(body.result.structuredContent.postId, 601);
  const create = value.calls.find((call) => call[0] === "create")[1];
  assert.equal(create.userId, 22);
  assert.equal(create.publish, true);
  assert.match(create.idempotencyKey, /^mcp:/);

  // Reusing the same JSON-RPC callId across reconnects with different content must produce distinct keys,
  // while retrying identical content must remain idempotent even with a new callId.
  await handleMcpTransportRequest(request("/mcp", "tools/call", "turn-1", {
    name: "publish_post", arguments: { categoryId: "ai", title: "Second Article", content: "completely different body" },
  }, "full"), value.oauth, value.service);
  await handleMcpTransportRequest(request("/mcp", "tools/call", "turn-2", {
    name: "publish_post", arguments: { categoryId: "ai", title: "Hello", content: "large enough article body" },
  }, "full"), value.oauth, value.service);
  const creates = value.calls.filter((call) => call[0] === "create").map((call) => call[1].idempotencyKey);
  assert.equal(creates.length, 3);
  assert.notEqual(creates[0], creates[1]);
  assert.equal(creates[0], creates[2]);
});

test("MCP rejects invalid JSON-RPC ids before executing a tool", async () => {
  const value = fixture();
  const response = await handleMcpTransportRequest(request("/api/mcp/csdn", "tools/call", true, {
    name: "sync_post_to_csdn", arguments: { postId: 88 },
  }, "full"), value.oauth, value.service);
  const body = await response.json();
  assert.equal(response.status, 400);
  assert.equal(body.error.code, -32600);
  assert.equal(value.calls.some((call) => call[0] === "sync" || call[0] === "charge"), false);
});

test("MCP CSDN status reads the stored credential instead of the remote browser session", async () => {
  const service = new PlatformMcpService(
    { async list() { return { records: [] }; }, async get() { return { id: 1 }; }, async create() { return { id: 1 }; }, async update() { return { id: 1 }; }, async delete() {} },
    { async sync(input) { return { ...input, externalId: "x", url: null }; } },
    { async flatPoints() { return 0; }, async charge() {} },
    { async status() { return { status: "AUTHORIZED", accountName: "xander" }; } },
    { blog: true, csdn: true, dual: true, juejin: true, wechat_mp: true },
  );
  const value = await service.call("/api/mcp/csdn", { userId: 7, clientId: "client", scopes: ["csdn:status"] }, 1, "get_csdn_auth_status", {});
  assert.equal(value.structuredContent.authorized, true);
  assert.equal(value.structuredContent.accountName, "xander");
});

test("MCP exposes the WeChat Official Account server with its own identity and scopes", async () => {
  const value = fixture();
  const initialized = await handleMcpTransportRequest(request("/api/mcp/wechat_mp", "initialize", 1, {
    protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" },
  }, "full"), value.oauth, value.service);
  assert.equal((await initialized.json()).result.serverInfo.name, "xander-wechat-mp");

  const tools = await handleMcpTransportRequest(request("/api/mcp/wechat_mp", "tools/list", 2, {}, "full"), value.oauth, value.service);
  assert.deepEqual((await tools.json()).result.tools.map((tool) => tool.name),
    ["list_categories", "get_wechat_mp_auth_status", "sync_post_to_wechat_mp", "publish_article_to_wechat_mp", "sync_wechat_pictures_to_draft"]);

  const refused = await handleMcpTransportRequest(request("/api/mcp/wechat_mp", "tools/call", 3, {
    name: "sync_post_to_wechat_mp", arguments: { postId: 91 },
  }, "wechat_status"), value.oauth, value.service);
  assert.equal((await refused.json()).result.isError, true);
  assert.equal(value.calls.some((call) => call[0] === "sync"), false);

  const published = await handleMcpTransportRequest(request("/api/mcp/wechat_mp", "tools/call", 4, {
    name: "sync_post_to_wechat_mp", arguments: { postId: 91, force: true },
  }, "full"), value.oauth, value.service);
  assert.equal((await published.json()).result.structuredContent.platform, "wechat_mp");
  assert.deepEqual(value.calls.find((call) => call[0] === "sync")[1],
    { userId: 22, postId: 91, platform: "wechat_mp", force: true });
});

test("Unified /mcp endpoint exposes all 31 workspace, blog, and multi-platform publishing tools with per-scope isolation", async () => {
  const workspaceCalls = [];
  const principalByToken = new Map([
    ["all", {
      userId: 88,
      clientId: "claude-code",
      scopes: [
        "workspace:read", "workspace:write",
        "blog:read", "blog:write",
        "csdn:status", "csdn:publish",
        "juejin:status", "juejin:publish",
        "wechat_mp:status", "wechat_mp:publish",
        "publish:dual",
      ],
    }],
    ["readOnly", { userId: 88, clientId: "reader", scopes: ["workspace:read"] }],
  ]);
  const oauth = {
    async authenticateBearer(value) {
      return value?.startsWith("Bearer ") ? principalByToken.get(value.slice(7)) ?? null : null;
    },
    publicBaseUrl() { return "https://api.xiaodongding.dpdns.org"; },
  };
  const workspace = {
    async listConversations(input) { workspaceCalls.push(["listConversations", input]); return { items: [{ id: 12, title: "第一集分镜" }] }; },
    async getConversation(input) { workspaceCalls.push(["getConversation", input]); return { conversation: { id: input.conversationId }, messages: [] }; },
    async listProjects(input) { workspaceCalls.push(["listProjects", input]); return { items: [{ id: 5, name: "赛博山海经" }] }; },
    async createProject(input) { workspaceCalls.push(["createProject", input]); return { id: 6, name: input.name }; },
    async bindConversationProject(input) { workspaceCalls.push(["bindConversationProject", input]); return { id: input.conversationId, projectId: input.projectId }; },
    async getProjectKnowledge(input) { workspaceCalls.push(["getProjectKnowledge", input]); return { project: { id: input.projectId }, documents: [], files: [], galleries: [] }; },
    async readProjectDocument(input) { workspaceCalls.push(["readProjectDocument", input]); return { document: { path: input.path, version: 1, content: "# EP01" } }; },
    async saveProjectDocument(input) { workspaceCalls.push(["saveProjectDocument", input]); return { revision: { path: input.path, version: input.expectedVersion + 1, state: input.state } }; },
    async reviewProjectDocument(input) { workspaceCalls.push(["reviewProjectDocument", input]); return { revision: { path: input.path, version: input.expectedVersion, state: input.state } }; },
    async searchProjectHistory(input) { workspaceCalls.push(["searchProjectHistory", input]); return { hits: [] }; },
    async getMediaAsset(input) {
      workspaceCalls.push(["getMediaAsset", input]);
      if (input.assetId) {
        return {
          asset: { assetId: input.assetId, title: "舅舅现年.png", url: `https://api-ppt.dsircity.top/v1/local-media/asset-${input.assetId}.png`, contentType: "image/png", width: 1024, height: 1024, imageIncluded: Boolean(input.includeImage) },
          ...(input.includeImage ? { inlineImages: [{ assetId: input.assetId, mimeType: "image/png", dataBase64: "iVBORw0KGgo=", byteLength: 8 }] } : {}),
        };
      }
      return {
        assets: (input.assetIds || []).map((id) => ({ assetId: id, title: `#${id}`, url: `https://api-ppt.dsircity.top/v1/local-media/asset-${id}.png`, contentType: "image/png", width: 1024, height: 1024 })),
      };
    },
  };
  const pictureCalls = [];
  const uploadCalls = [];
  const service = new PlatformMcpService(
    { async list() { return { records: [] }; }, async get() { return { id: 1 }; }, async create() { return { id: 700 }; }, async update() { return { id: 1 }; }, async delete() {} },
    { async sync(input) { return { ...input, externalId: "ext-1", url: "https://example.com/1" }; } },
    { async flatPoints() { return 0; }, async charge() {} },
    { async status() { return { status: "AUTHORIZED" }; } },
    { unified: true },
    workspace,
    {
      async syncPictureDraft(input) {
        pictureCalls.push(input);
        return {
          localPostId: 71,
          externalId: "wx-newspic-draft-1",
          delivery: "draft",
          articleType: "newspic",
          appId: "wx123456",
          nickname: "DinQor测试号",
          imageCount: input.assetIds.length,
        };
      },
    },
    {
      async uploadImage(input) {
        uploadCalls.push({ userId: input.userId, fileName: input.fileName, contentType: input.contentType, size: input.bytes.byteLength });
        return {
          assetId: 501,
          url: "https://api-ppt.dsircity.top/v1/local-media/asset-501.png",
          contentType: input.contentType,
          width: 1080,
          height: 1440,
          fileName: input.fileName,
        };
      },
    },
  );

  const initRes = await handleMcpTransportRequest(request("/mcp", "initialize", 1, {}, "all"), oauth, service);
  assert.equal((await initRes.json()).result.serverInfo.name, "dinqorai-mcp");

  const listRes = await handleMcpTransportRequest(request("/mcp", "tools/list", 2, {}, "all"), oauth, service);
  const toolNames = (await listRes.json()).result.tools.map((t) => t.name);
  assert.equal(toolNames.length, 31);
  assert.ok(toolNames.includes("notify_task_failed"));
  assert.ok(toolNames.includes("notify_task_completed"));
  for (const expected of [
    "list_conversations", "get_conversation", "list_projects", "create_project",
    "bind_conversation_project", "get_project_knowledge", "read_project_document",
    "save_project_document", "review_project_document", "search_project_history",
    "get_media_asset", "upload_media_asset",
    "list_categories", "list_posts", "publish_post", "update_post", "mark_post_synced", "sync_post_to_csdn", "sync_post_to_juejin",
    "sync_post_to_wechat_mp", "sync_wechat_pictures_to_draft",
  ]) {
    assert.ok(toolNames.includes(expected), `missing unified tool ${expected}`);
  }
  assert.equal(toolNames.includes("publish_to_both"), false);

  const convsRes = await handleMcpTransportRequest(request("/mcp", "tools/call", 3, {
    name: "list_conversations", arguments: { projectId: 5 },
  }, "readOnly"), oauth, service);
  assert.equal((await convsRes.json()).result.structuredContent.ok, true);
  assert.deepEqual(workspaceCalls[0], ["listConversations", { userId: 88, page: 1, size: 20, search: "", projectId: 5 }]);

  const writeDenied = await handleMcpTransportRequest(request("/mcp", "tools/call", 4, {
    name: "save_project_document",
    arguments: { projectId: 5, path: "episodes/ep02.md", expectedVersion: 0, content: "# 第二集" },
  }, "readOnly"), oauth, service);
  assert.equal((await writeDenied.json()).result.isError, true);

  const writeOk = await handleMcpTransportRequest(request("/mcp", "tools/call", 5, {
    name: "save_project_document",
    arguments: { projectId: 5, path: "episodes/ep02.md", expectedVersion: 0, content: "# 第二集完整剧本", state: "confirmed" },
  }, "all"), oauth, service);
  const writeBody = await writeOk.json();
  assert.equal(writeBody.result.structuredContent.ok, true);
  assert.equal(writeBody.result.structuredContent.revision.version, 1);

  const assetRes = await handleMcpTransportRequest(request("/mcp", "tools/call", 6, {
    name: "get_media_asset",
    arguments: { assetId: 491 },
  }, "readOnly"), oauth, service);
  const assetBody = await assetRes.json();
  assert.equal(assetBody.result.structuredContent.ok, true);
  assert.equal(assetBody.result.structuredContent.asset.assetId, 491);
  assert.equal(assetBody.result.structuredContent.inlineImages, undefined);
  assert.equal(assetBody.result.content.length, 2);
  assert.equal(assetBody.result.content[0].type, "text");
  assert.deepEqual(assetBody.result.content[1], {
    type: "image",
    data: "iVBORw0KGgo=",
    mimeType: "image/png",
  });

  const batchRes = await handleMcpTransportRequest(request("/mcp", "tools/call", 7, {
    name: "get_media_asset",
    arguments: { assetIds: [491, 492, 493] },
  }, "readOnly"), oauth, service);
  const batchBody = await batchRes.json();
  assert.equal(batchBody.result.structuredContent.ok, true);
  assert.equal(batchBody.result.structuredContent.assets.length, 3);
  assert.equal(batchBody.result.content.length, 1);

  const picDenied = await handleMcpTransportRequest(request("/mcp", "tools/call", 8, {
    name: "sync_wechat_pictures_to_draft",
    arguments: { categoryId: "ai", tags: ["图集"], title: "第三集人物定妆", caption: "九宫格人物设定", assetIds: [491, 492] },
  }, "readOnly"), oauth, service);
  assert.equal((await picDenied.json()).result.isError, true);

  const picOk = await handleMcpTransportRequest(request("/mcp", "tools/call", 9, {
    name: "sync_wechat_pictures_to_draft",
    arguments: { categoryId: "ai", tags: ["图集"], title: "第三集人物定妆", caption: "九宫格人物设定", assetIds: [491, 492, 493] },
  }, "all"), oauth, service);
  const picBody = await picOk.json();
  assert.equal(picBody.result.structuredContent.ok, true);
  assert.equal(picBody.result.structuredContent.articleType, "newspic");
  assert.equal(picBody.result.structuredContent.externalId, "wx-newspic-draft-1");
  assert.equal(picBody.result.structuredContent.imageCount, 3);
  assert.equal(picBody.result.structuredContent.localPostId, 71);
  assert.deepEqual(pictureCalls, [{
    categoryId: "ai", tags: ["图集"],
    userId: 88,
    title: "第三集人物定妆",
    caption: "九宫格人物设定",
    assetIds: [491, 492, 493],
    force: false,
  }]);

  const uploadDenied = await handleMcpTransportRequest(request("/mcp", "tools/call", 10, {
    name: "upload_media_asset",
    arguments: { imageBase64: "data:image/png;base64,iVBORw0KGgo=", fileName: "slide-01.png" },
  }, "readOnly"), oauth, service);
  assert.equal((await uploadDenied.json()).result.isError, true);

  const uploadOk = await handleMcpTransportRequest(request("/mcp", "tools/call", 11, {
    name: "upload_media_asset",
    arguments: { imageBase64: "data:image/png;base64,iVBORw0KGgo=", fileName: "slide-01.png" },
  }, "all"), oauth, service);
  const uploadBody = await uploadOk.json();
  assert.equal(uploadBody.result.structuredContent.ok, true);
  assert.equal(uploadBody.result.structuredContent.assetId, 501);
  assert.deepEqual(uploadCalls, [{ userId: 88, fileName: "slide-01.png", contentType: "image/png", size: 8 }]);
});

test("completion notifications require consent, restrict recipients and reuse the delivery key", async () => {
  const calls = [];
  let status = "SENT";
  const service = new PlatformMcpService({}, {}, {}, {}, { unified: true }, undefined, undefined, undefined, {
    async recipient(id, event) { return { enabled: event === "completed", email: id === 42 ? "owner@example.test" : null }; },
    async send(id, body) { calls.push({ id, body }); return status; },
  });
  const owner = { userId: 42, clientId: "agent", scopes: ["mail:notify"] };
  const args = { taskId: "run-42", title: "Report", summary: "Done" };
  const invoke = (user, input = args, id = 1) => service.call("/mcp", user, id, "notify_task_completed", input);
  await assert.rejects(invoke({ ...owner, scopes: ["workspace:write"] }), { code: "INSUFFICIENT_SCOPE" });
  await assert.rejects(service.call("/mcp", owner, 3, "notify_task_failed", args), { code: "NOTIFICATIONS_DISABLED" });
  await assert.rejects(invoke({ ...owner, userId: 43 }), { code: "EMAIL_REQUIRED" });
  for (const extra of [{ recipientEmail: "other@example.test" }, { title: "Hi\nBcc: other" }, { summary: " " }]) {
    await assert.rejects(invoke(owner, { ...args, ...extra }), { code: "INVALID_ARGUMENT" });
  }
  assert.equal(calls.length, 0);
  const response = await invoke(owner);
  assert.equal(response.structuredContent.status, "SENT");
  assert.ok(!JSON.stringify(response).includes("owner@example.test"));
  await invoke(owner, args, 2);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[0].id, 42);
  assert.equal(calls[0].body.recipientEmail, "owner@example.test");
  assert.equal(calls[0].body.clientRequestId, "mcp:run-42");
  status = "FAILED";
  assert.equal((await invoke(owner, { ...args, taskId: "run-43" })).isError, true);
});

test("MCP mail adapters authenticate internal requests and keep the recipient out of results", async () => {
  const { ContentMcpMapper, CoreMcpBillingMapper } = await import("../.test-build/mappers/content-mcp-mapper.js");
  const env = {
    CORE_SERVICE_URL: "https://core.test", CORE_SERVICE_TOKEN: "core-test",
    CONTENT_AUTOMATION_SERVICE_URL: "https://content.test", CONTENT_AUTOMATION_SERVICE_TOKEN: "content-test",
  };
  const fetcher = async (url, init) => {
    const request = new Request(url, init);
    const body = await request.json();
    if (request.url === "https://core.test/internal/v1/mcp/notification-email") {
      assert.equal(request.headers.get("x-dinqor-service-token"), "core-test");
      assert.deepEqual(body, { userId: 42, event: "failed" });
      return Response.json({ code: 200, data: { enabled: true, email: "owner@example.test" } });
    }
    assert.equal(request.url, "https://content.test/internal/content-automation/mail/send");
    assert.equal(request.headers.get("x-dinqor-service-token"), "content-test");
    assert.equal(request.headers.get("x-user-id"), "42");
    assert.equal(body.recipientEmail, "owner@example.test");
    return Response.json({ code: 200, data: { ...body, status: "SENT" } });
  };
  const { email: recipientEmail } = await new CoreMcpBillingMapper(env, fetcher).recipient(42, "failed");
  const status = await new ContentMcpMapper(env, fetcher).sendNotification(42, {
    recipientEmail, clientRequestId: "mcp:test", subject: "Report", message: "Done",
  });
  assert.equal(status, "SENT");
});

test("update_post publishes an existing draft in place and mark_post_synced backfills the link", async () => {
  const calls = [];
  const blog = {
    async update(...args) { calls.push(["update", ...args]); return { id: args[1], status: args[2].status, wechatMpSynced: false, platformSync: [] }; },
    async linkPlatformSync(...args) {
      calls.push(["link", ...args]);
      return { id: args[1], status: 1, wechatMpSynced: true, platformSync: [{ platform: "wechat_mp", externalId: args[2].externalId, url: args[2].url, kind: args[2].delivery }] };
    },
  };
  const service = new PlatformMcpService(blog, {}, {}, {}, { unified: true });
  const owner = { userId: 22, clientId: "agent", scopes: ["blog:write", "wechat_mp:publish"] };

  const published = await service.call("/mcp", owner, 1, "update_post",
    { postId: 158, categoryId: "ai", coverImage: "https://example.test/cover.jpg", status: 1 });
  assert.equal(published.structuredContent.status, 1);
  assert.deepEqual(calls[0], ["update", 22, 158,
    { categoryId: "ai", coverImage: "https://example.test/cover.jpg", status: 1 }]);
  await assert.rejects(service.call("/mcp", owner, 2, "update_post", { postId: 158, status: -1 }),
    { code: "INVALID_ARGUMENT" });

  const linked = await service.call("/mcp", owner, 3, "mark_post_synced", {
    postId: 158, platform: "wechat_mp", externalId: "https://mp.weixin.qq.com/s/example",
    url: "https://mp.weixin.qq.com/s/example", delivery: "published",
  });
  assert.equal(linked.structuredContent.wechatMpSynced, true);
  assert.equal(linked.structuredContent.platformSync[0].kind, "published");
  assert.deepEqual(calls[1][3], {
    platform: "wechat_mp", externalId: "https://mp.weixin.qq.com/s/example",
    url: "https://mp.weixin.qq.com/s/example", delivery: "published",
  });
  await assert.rejects(service.call("/mcp", owner, 4, "mark_post_synced",
    { postId: 158, platform: "wechat_mp", externalId: "m", url: "javascript:alert(1)" }),
    { code: "INVALID_ARGUMENT" });
});

test("sync_wechat_pictures_to_draft links the draft to a local post when postId is given", async () => {
  const links = [];
  let failLink = false;
  const blog = {
    async linkPlatformSync(...args) {
      if (failLink) throw new Error("文章不存在");
      links.push(args);
      return { id: args[1], wechatMpSynced: true };
    },
  };
  const pictures = {
    async syncPictureDraft(input) {
      return { externalId: "wx-media-9", delivery: "draft", articleType: "newspic", appId: "wx-app", nickname: "因可", imageCount: input.assetIds.length };
    },
  };
  const service = new PlatformMcpService(blog, {}, {}, {}, { unified: true }, undefined, pictures);
  const owner = { userId: 22, clientId: "agent", scopes: ["blog:write", "wechat_mp:publish"] };
  const args = { title: "贴图标题", caption: "说明", assetIds: [708, 709], postId: 158 };

  const linked = await service.call("/mcp", owner, 1, "sync_wechat_pictures_to_draft", args);
  assert.equal(linked.structuredContent.linked, true);
  assert.deepEqual(links, [[22, 158, { platform: "wechat_mp", externalId: "wx-media-9", url: null, delivery: "draft" }]]);

  // 草稿已建好时关联失败不能让整次调用失败，否则重试会重复建草稿。
  failLink = true;
  const unlinked = await service.call("/mcp", owner, 2, "sync_wechat_pictures_to_draft", args);
  assert.equal(unlinked.structuredContent.ok, true);
  assert.equal(unlinked.structuredContent.linked, false);
  assert.equal(unlinked.structuredContent.externalId, "wx-media-9");

  await assert.rejects(
    service.call("/mcp", { ...owner, scopes: ["wechat_mp:publish"] }, 3, "sync_wechat_pictures_to_draft", args),
    { code: "INSUFFICIENT_SCOPE" },
  );
});

test("catalog discovery works for write clients and missing category never delivers", async () => {
  const categories = [{id:"ai",name:"人工智能"}];
  const service = new PlatformMcpService({categories:async()=>categories}, {}, {}, {}, {unified:true}, undefined, {
    syncPictureDraft(){assert.fail("unexpected delivery");},
  });
  const owner = {userId:22,clientId:"agent",scopes:["blog:write","wechat_mp:publish"]};
  assert.deepEqual((await service.call("/mcp", owner, 1, "list_categories", {})).structuredContent.categories,categories);
  for (const name of ["sync_wechat_pictures_to_draft","create_draft","publish_post","publish_article_to_wechat_mp"]) {
    await assert.rejects(service.call("/mcp",owner,2,name,{title:"Test",caption:"Body",content:"Body",assetIds:[7]}), /list_categories/);
  }
});

test("MCP source links are independent of destination delivery", async () => {
  for (const [platform, delivery] of [["csdn", "draft"], ["juejin", "published"]]) {
    const { calls, oauth, service } = fixture();
    const path = "/api/mcp/" + platform;
    const name = "sync_post_to_" + platform;
    const list = await handleMcpTransportRequest(request(path, "tools/list", 1, {}, "publisher"), oauth, service);
    const tool = (await list.json()).result.tools.find((item) => item.name === name);
    assert.equal(tool.inputSchema.properties.includeSourceLink.default, false);
    for (const args of [{ includeSourceLink: "true" }, { delivery: "invalid" }]) {
      const bad = await handleMcpTransportRequest(request(path, "tools/call", 2, {
        name, arguments: { postId: 88, ...args },
      }, "publisher"), oauth, service);
      assert.equal((await bad.json()).result.isError, true);
    }
    assert.deepEqual(calls, []);
    const response = await handleMcpTransportRequest(request(path, "tools/call", 3, {
      name, arguments: { postId: 88, includeSourceLink: true, delivery },
    }, "publisher"), oauth, service);
    assert.equal((await response.json()).result.structuredContent.delivery, delivery);
    const input = calls.find(([key]) => key === "sync")[1];
    assert.equal(input.includeSourceLink, true);
    assert.equal(input.delivery, delivery);
  }
});

test("Content MCP mapper sends the link flag and returns actual delivery", async () => {
  const { ContentMcpMapper } = await import("../.test-build/mappers/content-mcp-mapper.js");
  let sent;
  const mapper = new ContentMcpMapper({
    CONTENT_AUTOMATION_SERVICE_URL: "https://content.test", CONTENT_AUTOMATION_SERVICE_TOKEN: "test",
  }, async (_, init) => {
    sent = JSON.parse(init.body);
    return Response.json({ platform: "csdn", externalId: "receipt", delivery: "draft" });
  });
  const receipt = await mapper.sync({ userId: 22, postId: 88, platform: "csdn", includeSourceLink: true, delivery: "draft" });
  assert.equal(sent.includeSourceLink, true);
  assert.equal(sent.delivery, "draft");
  assert.equal(receipt.delivery, "draft");
});
