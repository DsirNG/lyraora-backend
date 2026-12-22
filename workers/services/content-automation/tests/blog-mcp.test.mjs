import assert from "node:assert/strict";
import test from "node:test";
import { handleBlogMcpRequest } from "../.test-build/controllers/blog-mcp-controller.js";
import { BlogMcpService } from "../.test-build/services/blog-mcp-service.js";

test("protected MCP article contract delegates owner-scoped create and retry identity to Content", async () => {
  const creations = [];
  const creation = {
    async create(input) { creations.push(input); return { id: 501, userId: input.userId, title: input.title, content: input.content }; },
  };
  const management = {
    async listMine(...args) { return { records: [], total: 0, ownerArgs: args }; },
    async findMine(userId, postId) { return { id: postId, userId, title: "owned" }; },
    async update(userId, postId, input) { return { id: postId, userId, input }; },
    async moveToTrash() {},
  };
  const service = new BlogMcpService(creation, management);
  const request = new Request("https://content.test/internal/platform-integration/mcp/blog", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ operation: "create", categoryId: "ai", userId: 44, idempotencyKey: "mcp:call-1", title: "Draft", content: "Body", publish: false }),
  });
  const response = await handleBlogMcpRequest(request, service);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.userId, 44);
  assert.equal(creations[0].userId, 44);
  assert.equal(creations[0].idempotencyKey, "mcp:call-1");
  assert.equal(creations[0].publish, false);
  assert.equal(creations[0].categoryId, "ai");
});

test("Content MCP article contract enforces owner and bounds list payloads", async () => {
  const calls = [];
  const service = new BlogMcpService({}, {
    async listMine(...args) {
      calls.push(args);
      return { records: [{ id: 91, title: "A", content: "large OSS body" }], total: 1 };
    },
  });
  const response = await handleBlogMcpRequest(new Request("https://content.test/internal/platform-integration/mcp/blog", {
    method: "POST", body: JSON.stringify({ operation: "list", userId: 17, page: 500, size: 50, search: "draft" }),
  }), service);
  assert.equal(response.status, 200);
  assert.deepEqual(calls[0], [17, null, "draft", 10, 10]);
  assert.deepEqual(await response.json(), { records: [{ id: 91, title: "A" }], total: 1 });

  const badOwner = await handleBlogMcpRequest(new Request("https://content.test/internal/platform-integration/mcp/blog", {
    method: "POST", body: JSON.stringify({ operation: "list", userId: "17" }),
  }), service);
  assert.equal(badOwner.status, 400);
});

test("MCP update publishes an existing draft via status without touching other fields", async () => {
  const calls = [];
  const service = new BlogMcpService({}, {
    async update(...args) { calls.push(["update", ...args]); return { id: args[1], status: 0 }; },
    async updateStatus(...args) { calls.push(["updateStatus", ...args]); return { id: args[1], status: 1, wechatMpSynced: true }; },
    async findMine(userId, postId) { return { id: postId, userId, status: 0 }; },
  });
  const post = await service.update(44, 158, { status: 1 });
  assert.equal(post.status, 1);
  assert.deepEqual(calls, [["updateStatus", 44, 158, { status: 1 }]]);

  const edited = await service.update(44, 158, { categoryId: "ai", status: 1 });
  assert.equal(edited.status, 1);
  assert.deepEqual(calls[1], ["update", 44, 158, { categoryId: "ai" }]);

  await assert.rejects(service.update(44, 158, { status: -1 }), /status 只能是 0/);
});

test("MCP link_platform_sync backfills an existing platform product onto the local post", async () => {
  const calls = [];
  const service = new BlogMcpService({}, {
    async markPlatformSynced(...args) {
      calls.push(args);
      return { id: args[1], wechatMpSynced: true, platformSync: [{ platform: "wechat_mp", externalId: "media-1", url: null, kind: "draft" }] };
    },
  });
  const response = await handleBlogMcpRequest(new Request("https://content.test/internal/platform-integration/mcp/blog", {
    method: "POST",
    body: JSON.stringify({
      operation: "link_platform_sync", userId: 44, postId: 158,
      input: { platform: "wechat_mp", externalId: "media-1", url: null, delivery: "draft" },
    }),
  }), service);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).wechatMpSynced, true);
  assert.deepEqual(calls, [[44, 158, { platform: "wechat_mp", externalId: "media-1", url: null, delivery: "draft" }]]);
});
