/** Plugin gallery: install lifecycle, capability grants, tool policy, and HTTP contract on the REAL D1 mapper. */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AgentPluginError, AgentPluginService } from "../src/services/agent-plugin-service.js";
import { D1AgentPluginMapper } from "../src/mappers/d1-agent-plugin-mapper.js";
import { applyPluginToolPolicy, UNRESTRICTED_TOOL_POLICY } from "../src/services/agent-plugin-policy.js";
import { handleAgentPluginRequest } from "../src/controllers/agent-plugin-controller.js";
import { ALL_PUBLISH_PLATFORMS, PUBLISH_POST_TOOL } from "../src/services/agent-tool-definitions.js";
import { TestD1 } from "./support/d1.js";

const MIGRATION = readFileSync(new URL("../migrations/0020_agent_plugin_installs.sql", import.meta.url), "utf8");
const make = () => {
  const db = new TestD1(MIGRATION);
  return { db, svc: new AgentPluginService(new D1AgentPluginMapper(db as any)) };
};
const ALL = ["blog_read", "blog_write", "publish_csdn", "publish_juejin", "publish_wechat", "publish_local"];
const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });

test("platform plugin is installed with every capability by default (no behaviour change)", async () => {
  const { svc } = make();
  const dinqor = (await svc.list(1)).find((plugin) => plugin.key === "dinqor")!;
  assert.equal(dinqor.installed, true);
  assert.deepEqual(dinqor.grantedCapabilities, ALL);
  const policy = await svc.toolPolicy(1);
  // Only third-party tools (not yet connected) are hidden; every platform tool keeps working as before.
  assert.deepEqual([...policy.blockedTools].filter((tool) => !/^(github|gmail|google_calendar|notion)_/.test(tool)), []);
  assert.ok(policy.blockedTools.has("gmail_search_messages") && policy.blockedTools.has("github_list_repos") && policy.blockedTools.has("google_calendar_list"));
  assert.deepEqual([...policy.publishPlatforms!].sort(), [...ALL_PUBLISH_PLATFORMS].sort());
});

test("coming-soon plugins are listed but cannot be installed", async () => {
  const { svc } = make();
  const github = (await svc.list(1)).find((plugin) => plugin.key === "github")!;
  assert.equal(github.status, "COMING_SOON");
  assert.equal(github.installed, false);
  await assert.rejects(() => svc.install(1, "github", ["x"]), (error: unknown) => error instanceof AgentPluginError && error.status === 409);
});

test("install validates keys and capabilities", async () => {
  const { svc } = make();
  await assert.rejects(() => svc.install(1, "nope", ["blog_read"]), (e: any) => e instanceof AgentPluginError && e.status === 404);
  await assert.rejects(() => svc.install(1, "dinqor", []), (e: any) => e instanceof AgentPluginError && e.status === 400);
  await assert.rejects(() => svc.install(1, "dinqor", ["blog_read", "drop_database"]), (e: any) => e instanceof AgentPluginError && e.status === 400);
});

test("granting a subset blocks the other tools and narrows publish platforms", async () => {
  const { svc } = make();
  const view = await svc.install(1, "dinqor", ["publish_juejin", "blog_read"]);
  assert.deepEqual(view.grantedCapabilities, ["blog_read", "publish_juejin"]);
  const policy = await svc.toolPolicy(1);
  assert.ok(policy.blockedTools.has("create_blog_draft"));
  assert.ok(policy.blockedTools.has("blog_generate"));
  assert.ok(!policy.blockedTools.has("publish_post"));
  assert.ok(!policy.blockedTools.has("query_posts"));
  assert.deepEqual(policy.publishPlatforms, ["juejin"]);

  const narrowed = applyPluginToolPolicy([PUBLISH_POST_TOOL, tool("create_blog_draft"), tool("query_posts")], policy);
  assert.deepEqual(narrowed.map((item) => item.name), ["publish_post", "query_posts"]);
  const platformEnum = ((narrowed[0].parameters.properties as any).platform).enum;
  assert.deepEqual(platformEnum, ["juejin"]);
  // The shared constant must not be mutated by narrowing.
  assert.ok(((PUBLISH_POST_TOOL.parameters.properties as any).platform).enum.includes("csdn"));
});

test("read-only grant hides every write and publish tool", async () => {
  const { svc } = make();
  await svc.install(1, "dinqor", ["blog_read"]);
  const policy = await svc.toolPolicy(1);
  for (const name of ["publish_post", "query_platform_connections", "create_blog_draft", "update_blog_draft", "blog_generate"]) {
    assert.ok(policy.blockedTools.has(name), name);
  }
  assert.ok(!policy.blockedTools.has("query_posts"));
});

test("uninstall keeps an UNINSTALLED row so the default does not re-enable the plugin", async () => {
  const { svc, db } = make();
  await svc.uninstall(1, "dinqor");
  const dinqor = (await svc.list(1)).find((plugin) => plugin.key === "dinqor")!;
  assert.equal(dinqor.installed, false);
  assert.deepEqual(dinqor.grantedCapabilities, []);
  const row = await db.prepare("SELECT status FROM agent_plugin_install WHERE user_id=1 AND plugin_key='dinqor'").first<{ status: string }>();
  assert.equal(row?.status, "UNINSTALLED");
  const policy = await svc.toolPolicy(1);
  assert.ok(policy.blockedTools.has("publish_post"));
  assert.ok(policy.blockedTools.has("query_posts"));
  await svc.install(1, "dinqor", ["blog_read"]);
  assert.equal((await svc.list(1)).find((plugin) => plugin.key === "dinqor")!.installed, true);
});

test("grants are isolated per user and re-saving keeps first install time", async () => {
  const { svc } = make();
  const first = await svc.install(1, "dinqor", ["blog_read"]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = await svc.updateCapabilities(1, "dinqor", ["blog_read", "blog_write"]);
  assert.equal(second.installedAt, first.installedAt);
  assert.deepEqual(second.grantedCapabilities, ["blog_read", "blog_write"]);
  const other = (await svc.list(2)).find((plugin) => plugin.key === "dinqor")!;
  assert.deepEqual(other.grantedCapabilities, ALL);
});

test("corrupt or removed stored capabilities never widen access", async () => {
  const { svc, db } = make();
  await db.prepare("INSERT INTO agent_plugin_install (user_id, plugin_key, status, capabilities_json) VALUES (1,'dinqor','INSTALLED','{not json')").run();
  assert.deepEqual((await svc.list(1)).find((plugin) => plugin.key === "dinqor")!.grantedCapabilities, []);
  await db.prepare("UPDATE agent_plugin_install SET capabilities_json='[\"blog_read\",\"retired_cap\"]' WHERE user_id=1").run();
  assert.deepEqual((await svc.list(1)).find((plugin) => plugin.key === "dinqor")!.grantedCapabilities, ["blog_read"]);
});

test("an unrestricted policy leaves definitions untouched", () => {
  const input = [PUBLISH_POST_TOOL, tool("query_posts")];
  assert.deepEqual(applyPluginToolPolicy(input, UNRESTRICTED_TOOL_POLICY), input);
});

const call = (svc: AgentPluginService, method: string, path: string, body?: unknown, user: number | Response = 7) =>
  handleAgentPluginRequest(
    new Request(`https://agent.test${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" } }),
    svc,
    async () => user,
  );

test("HTTP contract: list, install, update, uninstall and error mapping", async () => {
  const { svc } = make();
  const list = await call(svc, "GET", "/api/agent/plugins");
  assert.equal(list!.status, 200);
  assert.equal(((await list!.json()) as any).data.length, 7);

  const installed = await call(svc, "POST", "/api/agent/plugins/dinqor/install", { capabilities: ["blog_read"] });
  assert.equal(installed!.status, 200);
  assert.deepEqual(((await installed!.json()) as any).data.grantedCapabilities, ["blog_read"]);

  const updated = await call(svc, "PUT", "/api/agent/plugins/dinqor", { capabilities: ["blog_read", "publish_csdn"] });
  assert.deepEqual(((await updated!.json()) as any).data.grantedCapabilities, ["blog_read", "publish_csdn"]);

  assert.equal((await call(svc, "POST", "/api/agent/plugins/dinqor/install", { capabilities: [] }))!.status, 400);
  assert.equal((await call(svc, "POST", "/api/agent/plugins/dinqor/install", { capabilities: "blog_read" }))!.status, 400);
  assert.equal((await call(svc, "POST", "/api/agent/plugins/dinqor/install", { capabilities: [1] }))!.status, 400);
  assert.equal((await call(svc, "POST", "/api/agent/plugins/github/install", { capabilities: ["x"] }))!.status, 409);
  assert.equal((await call(svc, "PUT", "/api/agent/plugins/ghost", { capabilities: ["x"] }))!.status, 404);
  assert.equal((await call(svc, "PUT", "/api/agent/plugins/Bad..Key", { capabilities: ["x"] }))!.status, 404);

  const removed = await call(svc, "DELETE", "/api/agent/plugins/dinqor");
  assert.equal(removed!.status, 200);
  assert.equal(((await removed!.json()) as any).data, null);
});

test("HTTP contract: unrelated routes fall through and anonymous users are rejected", async () => {
  const { svc } = make();
  assert.equal(await call(svc, "GET", "/api/agent/skills"), null);
  assert.equal(await call(svc, "PATCH", "/api/agent/plugins"), null);
  assert.equal(await call(svc, "GET", "/api/agent/plugins/dinqor"), null);
  const denied = await call(svc, "GET", "/api/agent/plugins", undefined, new Response("no", { status: 401 }));
  assert.equal(denied!.status, 401);
});
