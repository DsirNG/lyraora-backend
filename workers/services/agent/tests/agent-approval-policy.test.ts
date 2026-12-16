import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { D1AgentUserPreferencesMapper } from "../src/mappers/d1-agent-user-preferences-mapper.js";
import { AgentConfigService } from "../src/services/agent-config-service.js";
import { handleAgentConfigRequest } from "../src/controllers/agent-config-controller.js";
import { shouldRequireApproval } from "../src/services/agent-approval-policy.js";
import { TestD1 } from "./support/d1.js";

function fullMigrationSchema(): string {
  const dir = new URL("../migrations/", import.meta.url);
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => readFileSync(new URL(name, dir), "utf8"))
    .join("\n");
}

test("shouldRequireApproval enforces ask, smart, and full_access policies while keeping local extension publish interactive", () => {
  // ask: always asks
  assert.equal(shouldRequireApproval("ask", "publish_post", "publish_post", { platform: "wechat_mp" }), true);
  assert.equal(shouldRequireApproval("ask", "content_mutation", "schedule_plan", {}), true);
  assert.equal(shouldRequireApproval("ask", "mcp_remote", "create_note", {}), true);

  // smart: auto-approves reversible/draft actions, asks on public/destructive ones
  assert.equal(shouldRequireApproval("smart", "publish_post", "publish_post", { platform: "wechat_mp" }), false);
  assert.equal(shouldRequireApproval("smart", "publish_post", "publish_post", { platform: "csdn" }), true);
  assert.equal(shouldRequireApproval("smart", "publish_post", "publish_post", { platform: "juejin" }), true);
  assert.equal(shouldRequireApproval("smart", "content_mutation", "schedule_plan", {}), false);
  assert.equal(shouldRequireApproval("smart", "content_mutation", "send_email", {}), true);
  assert.equal(shouldRequireApproval("smart", "content_mutation", "update_plan", { action: "DELETE" }), true);
  assert.equal(shouldRequireApproval("smart", "mcp_remote", "save_project_document", {}), false);
  assert.equal(shouldRequireApproval("smart", "mcp_remote", "delete_post", {}), true);

  // full_access: auto-approves all cloud/MCP/content mutations, but local browser extension still requires browser approval
  assert.equal(shouldRequireApproval("full_access", "publish_post", "publish_post", { platform: "csdn" }), false);
  assert.equal(shouldRequireApproval("full_access", "content_mutation", "send_email", {}), false);
  assert.equal(shouldRequireApproval("full_access", "mcp_remote", "delete_post", {}), false);
  assert.equal(shouldRequireApproval("full_access", "publish_post", "publish_post", { platform: "xiaohongshu" }), true);
});

test("approvalMode persists in agent_user_preferences via /api/agent/config/preferences", async (t) => {
  const db = new TestD1(fullMigrationSchema());
  t.after(() => db.raw.close());
  const mapper = new D1AgentUserPreferencesMapper(db as any);
  const service = new AgentConfigService({ AGENT_CHAT_ENABLED: "true", AGENT_MINIAPP_CHAT_ENABLED: "true" }, mapper);

  const initial = await service.getConfig(42);
  assert.equal(initial.approvalMode, "ask");

  const putRes = await handleAgentConfigRequest(
    new Request("https://agent.internal/api/agent/config/preferences", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ approvalMode: "full_access" }),
    }),
    service,
    async () => 42,
  );
  assert.equal(putRes?.status, 200);
  const putBody = await putRes!.json() as { data: { approvalMode: string } };
  assert.equal(putBody.data.approvalMode, "full_access");

  const reloaded = await service.getConfig(42);
  assert.equal(reloaded.approvalMode, "full_access");

  const badRes = await handleAgentConfigRequest(
    new Request("https://agent.internal/api/agent/config/preferences", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ approvalMode: "yolo" }),
    }),
    service,
    async () => 42,
  );
  assert.equal(badRes?.status, 400);
});
