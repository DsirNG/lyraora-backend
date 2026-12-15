import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  MCP_RESOURCE_SCOPES,
  MCP_SERVER_PATHS,
  MCP_SERVERS,
  MCP_SUPPORTED_SCOPES,
  isMcpServerPath,
  mcpServerFlags,
  mcpServerFor,
} from "../.test-build/interfaces/mcp-platform-catalog.js";
import { McpOAuthService } from "../.test-build/services/mcp-oauth-service.js";
import { PlatformMcpService } from "../.test-build/services/platform-mcp-service.js";

function allEnabled() {
  return Object.fromEntries(MCP_SERVERS.map((server) => [server.key, true]));
}

function service() {
  const blog = { async list() { return { records: [] }; }, async get() { return { id: 1 }; }, async create() { return { id: 1 }; }, async update() { return { id: 1 }; }, async delete() {} };
  const publication = { async sync(input) { return { ...input, externalId: "x", url: null }; } };
  const billing = { async flatPoints() { return 0; }, async charge() {} };
  const authorization = { async status() { return { status: "AUTHORIZED" }; }, async start() { return { status: "PENDING" }; } };
  const credentials = { async status() { return { status: "NOT_AUTHORIZED" }; }, async requireForVerification() { throw new Error("not authorized"); } };
  return new PlatformMcpService(blog, publication, billing, authorization, credentials, allEnabled());
}

test("every catalog entry is addressable, scoped, tool-bearing and OAuth-visible", () => {
  const mcp = service();
  for (const server of MCP_SERVERS) {
    assert.ok(server.paths.length > 0, `${server.key} must declare at least one path`);
    assert.ok(server.scopes.length > 0, `${server.key} must declare at least one scope`);
    for (const path of server.paths) {
      assert.equal(mcpServerFor(path)?.key, server.key, `${path} must resolve back to ${server.key}`);
      assert.equal(isMcpServerPath(path), true, `${path} must be recognised as an MCP endpoint`);
      assert.deepEqual(
        McpOAuthService.scopesForResource(`https://mcp.example${path}`),
        [...server.scopes],
        `${path} must advertise exactly its own scopes to the OAuth resource metadata`,
      );
      assert.deepEqual(
        MCP_RESOURCE_SCOPES[path],
        server.scopes,
        `${path} must be listed in the resource scope map`,
      );
      assert.ok(mcp.tools(path).length > 0, `${path} is enabled but exposes no tools`);
    }
    for (const scope of server.scopes) {
      assert.ok(MCP_SUPPORTED_SCOPES.includes(scope), `${scope} must be an accepted OAuth scope`);
    }
  }
});

test("paths and server names are unique, so no two servers shadow each other", () => {
  const paths = new Set();
  for (const path of MCP_SERVER_PATHS) {
    assert.equal(paths.has(path), false, `${path} is claimed by more than one server`);
    paths.add(path);
  }
  const names = new Set();
  for (const server of MCP_SERVERS) {
    assert.ok(server.serverName.trim().length > 0, `${server.key} needs a server name`);
    assert.equal(names.has(server.serverName), false, `${server.serverName} is used twice`);
    names.add(server.serverName);
  }
  assert.equal(MCP_SERVER_PATHS.length, MCP_SERVERS.reduce((total, server) => total + server.paths.length, 0));
});

test("each server is off until its own flag is literally true", () => {
  const off = mcpServerFlags({});
  for (const server of MCP_SERVERS) {
    assert.equal(off[server.key], false, `${server.key} must default to off`);
  }
  for (const server of MCP_SERVERS) {
    const env = Object.fromEntries(MCP_SERVERS.map((other) => [other.flag, other.key === server.key ? "true" : "false"]));
    const flags = mcpServerFlags(env);
    assert.equal(flags[server.key], true, `${server.flag} must switch on ${server.key}`);
    for (const other of MCP_SERVERS) {
      if (other.key === server.key) continue;
      assert.equal(flags[other.key], false, `${server.flag} must not switch on ${other.key}`);
    }
  }
  assert.equal(new Set(MCP_SERVERS.map((server) => server.flag)).size, MCP_SERVERS.length, "flag names must be unique");
  assert.equal(mcpServerFlags({ MCP_WECHAT_MP_ENABLED: "TRUE" }).wechat_mp, false, "only the literal true enables a server");
});

test("the gateway route table reaches every MCP path", () => {
  const routes = fileURLToPath(new URL("../../../services/gateway/src/routes.generated.ts", import.meta.url));
  const source = readFileSync(routes, "utf8")
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");
  for (const path of MCP_SERVER_PATHS) {
    assert.ok(
      source.includes(`"path": "${path}"`),
      `${path} is published as an MCP endpoint but the gateway route table has no entry for it; `
        + "declare it in scripts/generate-routes.mjs (workersOwnedRoutes) and regenerate",
    );
  }
});
